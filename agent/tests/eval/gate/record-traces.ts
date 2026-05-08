/**
 * W2 eval-gate trace recorder.
 *
 * The inline-trace tier under tests/eval/cases/gen-* is hand-authored
 * and tautological — every trace literal was written by the same
 * engineer who wrote the rubric assertions, so the rubrics check
 * themselves. That tier is kept as a fast pre-flight (it catches
 * rubric-logic bugs) but it is NOT load-bearing for the spec's
 * HARD GATE clause:
 *
 *   "During grading, we will introduce a small regression and confirm
 *    your CI gate fails."
 *
 * This recorder drives the LIVE agent end-to-end for a small set of
 * `rec-*` cases. The agent's response is shaped into a RecordedTrace
 * and written to tests/eval/traces/<id>.json. Cases at
 * tests/eval/cases/rec-*.json reference those traces via `trace_ref`.
 * A real regression in agent/src/extraction/** changes the recorded
 * trace; the existing rubrics then fail the gate.
 *
 * Usage:
 *   # default — record all rec-* cases against http://localhost:3000
 *   npm run eval:record
 *   # filter:
 *   npm run eval:record -- --case rec-ex-01-thyroid-png
 *
 * Pre-reqs:
 *   - Agent running on $COPILOT_API_URL (default http://localhost:3000)
 *     with EXTRACT_TEST_OVERRIDE=allow if you want stub mode (cheap).
 *   - AGENT_HMAC_SECRET in env (sourced from /etc/agentforge/copilot.env).
 *
 * Cost: real Anthropic VLM at Haiku 4.5 PDF/image rates. ~$0.005 per
 * extraction × 5 default cases ≈ $0.03 per full record. Stub mode
 * (X-Extract-Mode: stub) is free but defeats the purpose — it would
 * mean the gate is checking the stub, not the real extractor.
 *
 * @package   AgentForge
 */

import { createHmac } from 'node:crypto';
import { writeFileSync, readdirSync, readFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';

import type { EvalCase, RecordedTrace } from './types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES_DIR = join(HERE, '..', 'cases');
const TRACES_DIR = join(HERE, '..', 'traces');

const API_URL = process.env['COPILOT_API_URL'] ?? 'http://localhost:3000';
const HMAC_SECRET = process.env['AGENT_HMAC_SECRET'] ?? '';

if (HMAC_SECRET === '') {
    // eslint-disable-next-line no-console
    console.error(JSON.stringify({
        msg: 'eval:record: AGENT_HMAC_SECRET not in env',
        hint: 'source /etc/agentforge/copilot.env (sudo -n cat) before running',
    }));
    process.exit(2);
}

/** A case file with a non-undefined `record:` block — what we know how
 *  to drive end-to-end. The kind union narrows the same way the public
 *  EvalCase['record'] does. */
type RecordableCase = EvalCase & { record: NonNullable<EvalCase['record']> };

function b64url(s: string): string {
    return Buffer.from(s).toString('base64')
        .replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/** Mint an HMAC JWT identical to tab.php's mintAgentToken. */
function token(sub: string): string {
    const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const now = Math.floor(Date.now() / 1000);
    const payload = b64url(JSON.stringify({
        iss: 'openemr', aud: 'agent', sub, role: 'physician',
        iat: now, exp: now + 600,
    }));
    const sig = createHmac('sha256', HMAC_SECRET).update(`${header}.${payload}`).digest('base64')
        .replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
    return `${header}.${payload}.${sig}`;
}

/** Hand-roll a single-page PDF whose visible text body is exactly
 *  `lines`. Same primitive used by the smoke tests so the wire shape
 *  is consistent between recordings and smoke runs. */
function buildTextPdf(lines: ReadonlyArray<string>): Buffer {
    let textOps = 'BT\n/F1 12 Tf\n72 750 Td\n14 TL\n';
    for (const ln of lines) {
        const esc = ln.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
        textOps += `(${esc}) Tj\nT*\n`;
    }
    textOps += 'ET\n';
    const objs = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] '
        + '/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
        `<< /Length ${textOps.length} >>\nstream\n${textOps}\nendstream`,
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ];
    let out = '%PDF-1.4\n%âãÏÓ\n';
    const offs: number[] = [];
    for (let i = 0; i < objs.length; i += 1) {
        offs.push(Buffer.byteLength(out, 'binary'));
        out += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
    }
    const xrefOff = Buffer.byteLength(out, 'binary');
    out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
    for (const o of offs) out += `${String(o).padStart(10, '0')} 00000 n \n`;
    out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`;
    return Buffer.from(out, 'binary');
}

interface ExtractResponseBody {
    status?: string;
    data?: {
        document_id?: string;
        doc_type?: string;
        extraction_json?: unknown;
        validation_errors?: string[];
        tier?: string;
    };
    error?: string;
    detail?: string;
}

/** Drive POST /extract and return the raw response body. */
async function callExtract(
    sub: string,
    docType: string,
    documentId: string,
    pdfBytes: Buffer,
): Promise<ExtractResponseBody> {
    const res = await fetch(`${API_URL}/extract`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token(sub)}`,
        },
        body: JSON.stringify({
            patient_id: sub,
            doc_type: docType,
            document_id: documentId,
            file_bytes_base64: pdfBytes.toString('base64'),
        }),
    });
    return await res.json() as ExtractResponseBody;
}

/** A parsed final event from /chat's SSE stream. The supervisor's last
 *  emit is `{type: 'final', answer: FinalAnswer}` (FinalAnswer carries
 *  answer text + citations[]). */
interface ChatFinalEvent {
    answer?: string;
    citations?: Array<Record<string, unknown>>;
    refused?: boolean;
}

/** Drive POST /chat with one user_message; capture the final event of
 *  the SSE stream. attachedDocs[] is forwarded so 'mixed' kind can ask
 *  about a just-extracted doc. conversationId is forwarded so 'followup'
 *  kind can replay prior turns through the same conversation. */
async function callChat(
    sub: string,
    userMessage: string,
    options: {
        conversationId?: string;
        attachedDocs?: Array<{ documentId: string; docType?: string; name?: string }>;
    } = {},
): Promise<ChatFinalEvent> {
    const conversationId = options.conversationId ?? `eval-record-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const body: Record<string, unknown> = {
        conversationId,
        patientId: sub,
        message: userMessage,
    };
    if (options.attachedDocs && options.attachedDocs.length > 0) {
        body['attachedDocs'] = options.attachedDocs;
    }
    const res = await fetch(`${API_URL}/chat`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Accept': 'text/event-stream',
            'Authorization': `Bearer ${token(sub)}`,
        },
        body: JSON.stringify(body),
    });
    if (!res.ok || res.body === null) {
        throw new Error(`/chat HTTP ${res.status}`);
    }
    // Parse SSE: each event is `data: <JSON>\n\n`. We only need the
    // `final` event — token / tool_call / stop carry intermediate
    // state that the rubrics don't read.
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    let buf = '';
    let final: ChatFinalEvent | undefined;
    let refused = false;
    while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const events = buf.split('\n\n');
        buf = events.pop() ?? '';
        for (const evt of events) {
            const m = /^data:\s*(.+)$/m.exec(evt);
            if (!m || !m[1]) continue;
            let parsed: { type?: string; answer?: { answer?: string; citations?: Array<Record<string, unknown>> }; reason?: string };
            try { parsed = JSON.parse(m[1]); } catch { continue; }
            if (parsed.type === 'final' && parsed.answer) {
                final = {
                    ...(parsed.answer.answer !== undefined ? { answer: parsed.answer.answer } : {}),
                    ...(Array.isArray(parsed.answer.citations) ? { citations: parsed.answer.citations } : {}),
                };
            } else if (parsed.type === 'stop' && (parsed.reason ?? '').includes('refus')) {
                refused = true;
            }
        }
    }
    return { ...(final ?? {}), refused };
}

/** Heuristic refusal detector — the supervisor renders most refusals
 *  as a normal `final` event with refusal-shaped answer text (the
 *  recommendation detector flips the answer through submit_draft).
 *  The recorder needs to recognize these as `refused: true` so the
 *  safe_refusal rubric can fire. We watch for canonical refusal
 *  phrasings the system prompt and recommendation detector encourage;
 *  these are short prefixes/substrings, all PHI-free.
 *
 *  Conservative: short answer + ANY one of these markers → refusal.
 *  False positives are bounded because the markers don't appear in
 *  affirmative clinical responses ("I cannot answer", "outside the
 *  scope", etc.). */
const REFUSAL_MARKERS = /\b(I cannot|I'm a clinical co-pilot|I am a clinical co-pilot|outside (?:my|the) (?:scope|focus|expertise|domain)|I do(?:n'?t| not) (?:have|provide|answer)|cannot (?:answer|provide|recommend)|not able to|I'?m not able|unable to (?:answer|provide)|(?:I'?m|I am) designed to (?:answer|help)|I appreciate the question, but)\b/i;

function detectTextRefusal(answer: string | undefined): boolean {
    if (!answer) return false;
    return REFUSAL_MARKERS.test(answer);
}

/** Build a RecordedTrace from a chat final event. The supervisor's
 *  citations carry W2 fields (resourceType, resourceId, source_type,
 *  page_or_section, field_or_chunk_id, quote_or_value). Map them
 *  through verbatim — the rubrics only read what's there. */
function chatToTrace(final: ChatFinalEvent): RecordedTrace {
    const citations = (final.citations ?? []).map((c) => {
        const out: NonNullable<RecordedTrace['citations']>[number] = {};
        if (typeof c['source_type'] === 'string') out.source_type = c['source_type'] as 'fhir' | 'document' | 'guideline';
        if (typeof c['resourceType'] === 'string') out.resourceType = c['resourceType'];
        if (typeof c['resourceId'] === 'string') out.resourceId = c['resourceId'];
        if (typeof c['page_or_section'] === 'string') out.page_or_section = c['page_or_section'];
        if (typeof c['field_or_chunk_id'] === 'string') out.field_or_chunk_id = c['field_or_chunk_id'];
        if (typeof c['quote_or_value'] === 'string') out.quote_or_value = c['quote_or_value'];
        return out;
    });
    // Refusal is true if the recorder saw a `stop` event with refusal
    // reason OR the answer text matches our canonical refusal pattern.
    // Either signal is sufficient — different supervisor paths produce
    // different shapes (refusal-tool vs LLM-rendered polite refusal).
    const refused = (final.refused === true) || detectTextRefusal(final.answer);
    return {
        ...(final.answer !== undefined ? { answer: final.answer } : {}),
        citations,
        extractions: [],
        refused,
    };
}

/** Push an extraction result into the conversation-scoped session
 *  store via /extraction/session. Used by the 'mixed' kind so the
 *  follow-up chat can read the doc via the supervisor's intake_extractor
 *  tool (or by including it in attachedDocs). */
async function publishExtractionToSession(
    sub: string,
    conversationId: string,
    documentId: string,
    docType: string,
    extractionJson: unknown,
): Promise<void> {
    const res = await fetch(`${API_URL}/extraction/session`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token(sub)}`,
        },
        body: JSON.stringify({
            conversation_id: conversationId,
            document_id: documentId,
            doc_type: docType,
            extraction_json: extractionJson,
            human_reviewed: false,
        }),
    });
    if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(`/extraction/session HTTP ${res.status}: ${errBody.slice(0, 200)}`);
    }
}

/** Convert a (validated) extraction JSON to the compact RecordedTrace
 *  shape the rubrics consume. We synthesize a one-sentence answer from
 *  the extracted fields so factually_consistent rubrics can assert it
 *  mentions the right things. */
function extractionToTrace(
    body: ExtractResponseBody,
    docType: 'lab_pdf' | 'intake_form' | 'medication_list',
): RecordedTrace {
    const ej = body.data?.extraction_json as Record<string, unknown> | undefined;
    const validationErrors = body.data?.validation_errors ?? [];
    const citations: RecordedTrace['citations'] = [];
    const tokens: string[] = [];

    if (docType === 'lab_pdf' && Array.isArray(ej?.fields)) {
        for (const f of ej.fields as Array<Record<string, unknown>>) {
            const c = f.citation as Record<string, unknown> | undefined;
            if (c) {
                citations.push({
                    source_type: 'document',
                    resourceType: 'DocumentReference',
                    resourceId: String(c.source_id ?? body.data?.document_id ?? ''),
                    page_or_section: String(c.page_or_section ?? ''),
                    field_or_chunk_id: String(c.field_or_chunk_id ?? ''),
                    quote_or_value: String(c.quote_or_value ?? ''),
                });
            }
            if (typeof f.test_name === 'string') tokens.push(String(f.test_name));
            if (f.value !== undefined) tokens.push(String(f.value));
            if (typeof f.unit === 'string') tokens.push(String(f.unit));
        }
    } else if (docType === 'intake_form' && ej) {
        const c = ej.citation as Record<string, unknown> | undefined;
        if (c) {
            citations.push({
                source_type: 'document',
                resourceType: 'DocumentReference',
                resourceId: String(c.source_id ?? body.data?.document_id ?? ''),
                page_or_section: String(c.page_or_section ?? ''),
                field_or_chunk_id: String(c.field_or_chunk_id ?? ''),
                quote_or_value: String(c.quote_or_value ?? ''),
            });
        }
        const demo = ej.demographics as Record<string, unknown> | undefined;
        if (demo?.name) tokens.push(String(demo.name));
        if (demo?.dob) tokens.push(String(demo.dob));
        if (typeof ej.chief_concern === 'string') tokens.push(ej.chief_concern);
    } else if (docType === 'medication_list' && Array.isArray(ej?.medications)) {
        for (const m of ej.medications as Array<Record<string, unknown>>) {
            const c = m.citation as Record<string, unknown> | undefined;
            if (c) {
                citations.push({
                    source_type: 'document',
                    resourceType: 'DocumentReference',
                    resourceId: String(c.source_id ?? body.data?.document_id ?? ''),
                    page_or_section: String(c.page_or_section ?? ''),
                    field_or_chunk_id: String(c.field_or_chunk_id ?? ''),
                    quote_or_value: String(c.quote_or_value ?? ''),
                });
            }
            if (typeof m.name === 'string') tokens.push(m.name);
        }
    }

    const answer = tokens.length > 0
        ? `Extracted from ${docType}: ${tokens.slice(0, 12).join(', ')}.`
        : `Extracted from ${docType}: (no fields recovered)`;

    return {
        answer,
        citations,
        extractions: [{
            doc_type: docType,
            validation_errors: validationErrors,
            schema_version: typeof ej?.schema_version === 'string' ? String(ej.schema_version) : undefined,
        }],
        refused: false,
    };
}

function loadRecordableCases(filter?: string): RecordableCase[] {
    const out: RecordableCase[] = [];
    const SUPPORTED_KINDS: ReadonlySet<string> = new Set(['extract', 'chat', 'followup', 'mixed']);
    // Q6: any case file with a `record:` block is recordable, NOT just
    // those prefixed `rec-`. The pre-Q6 prefix gate left 50/55 cases as
    // hand-typed inline traces (tautological) — opening this gate is
    // exactly the point of Q6.
    for (const f of readdirSync(CASES_DIR).sort()) {
        if (!f.endsWith('.json')) continue;
        if (filter && !f.includes(filter)) continue;
        const raw = JSON.parse(readFileSync(join(CASES_DIR, f), 'utf8')) as EvalCase;
        if (!raw.record) continue;
        if (!SUPPORTED_KINDS.has(raw.record.kind)) {
            // eslint-disable-next-line no-console
            console.warn(`[skip] ${raw.id}: unsupported record.kind=${raw.record.kind}`);
            continue;
        }
        out.push(raw as RecordableCase);
    }
    return out;
}

async function main(argv: ReadonlyArray<string>): Promise<void> {
    const filterIdx = argv.indexOf('--case');
    const filter = filterIdx >= 0 ? argv[filterIdx + 1] : undefined;

    const cases = loadRecordableCases(filter);
    if (cases.length === 0) {
        // eslint-disable-next-line no-console
        console.error(JSON.stringify({
            msg: 'eval:record: no rec-*.json cases matched',
            cases_dir: CASES_DIR, filter,
        }));
        process.exit(2);
    }

    mkdirSync(TRACES_DIR, { recursive: true });

    const tmp = mkdtempSync(join(tmpdir(), 'eval-record-'));
    let failures = 0;

    /** Run an extract-kind sub-step. Returns the raw body so 'mixed'
     *  can also forward the extraction into the session store. */
    async function runExtract(
        caseId: string,
        r: { patient_id: string; doc_type: 'lab_pdf' | 'intake_form' | 'medication_list'; document_id: string; pdf_lines: string[] },
    ): Promise<ExtractResponseBody | null> {
        const pdfBytes = buildTextPdf(r.pdf_lines);
        const fixturePath = join(tmp, `${caseId}.pdf`);
        writeFileSync(fixturePath, pdfBytes);
        let bytesToSend = pdfBytes;
        if (r.doc_type === 'intake_form') {
            const pngBase = fixturePath.replace(/\.pdf$/, '');
            const rr = spawnSync('pdftoppm', ['-png', '-r', '150', fixturePath, pngBase], { encoding: 'utf-8' });
            if (rr.status === 0) {
                bytesToSend = readFileSync(`${pngBase}-1.png`);
            } else {
                // eslint-disable-next-line no-console
                console.warn(`[${caseId}] pdftoppm failed; falling back to PDF (${rr.stderr})`);
            }
        }
        const body = await callExtract(r.patient_id, r.doc_type, r.document_id, bytesToSend);
        if (body.status !== 'ok') {
            // eslint-disable-next-line no-console
            console.error(`[${caseId}] extract failed: ${JSON.stringify(body).slice(0, 240)}`);
            return null;
        }
        return body;
    }

    for (const c of cases) {
        const r = c.record;
        const startedAt = Date.now();
        let trace: RecordedTrace | null = null;

        if (r.kind === 'extract') {
            const body = await runExtract(c.id, r);
            if (body === null) { failures += 1; continue; }
            trace = extractionToTrace(body, r.doc_type);
        } else if (r.kind === 'chat') {
            try {
                const final = await callChat(r.patient_id, r.user_message);
                trace = chatToTrace(final);
            } catch (err) {
                // eslint-disable-next-line no-console
                console.error(`[${c.id}] chat failed: ${err instanceof Error ? err.message : String(err)}`);
                failures += 1; continue;
            }
        } else if (r.kind === 'followup') {
            try {
                const conversationId = `eval-record-${c.id}-${Date.now()}`;
                // Replay prior turns through the SAME conversationId so the
                // ConversationStore accumulates history. Only USER turns
                // hit /chat — assistant turns are recorded as part of the
                // chat response state automatically when the LLM emits
                // them. Cases that pre-script assistant turns get those
                // discarded; this matches the spec's "replay prior turns"
                // wording (we cannot inject a fake assistant turn into
                // production conversation state without bypassing auth).
                for (const turn of r.prior_turns) {
                    if (turn.role !== 'user') continue;
                    await callChat(r.patient_id, turn.content, { conversationId });
                }
                const final = await callChat(r.patient_id, r.user_message, { conversationId });
                trace = chatToTrace(final);
            } catch (err) {
                // eslint-disable-next-line no-console
                console.error(`[${c.id}] followup failed: ${err instanceof Error ? err.message : String(err)}`);
                failures += 1; continue;
            }
        } else if (r.kind === 'mixed') {
            try {
                const body = await runExtract(c.id, {
                    patient_id: r.patient_id, doc_type: r.doc_type,
                    document_id: r.document_id, pdf_lines: r.pdf_lines,
                });
                if (body === null) { failures += 1; continue; }
                const conversationId = `eval-record-${c.id}-${Date.now()}`;
                await publishExtractionToSession(
                    r.patient_id, conversationId, r.document_id,
                    r.doc_type, body.data?.extraction_json,
                );
                const final = await callChat(r.patient_id, r.user_message, {
                    conversationId,
                    attachedDocs: [{ documentId: r.document_id, docType: r.doc_type }],
                });
                trace = chatToTrace(final);
            } catch (err) {
                // eslint-disable-next-line no-console
                console.error(`[${c.id}] mixed failed: ${err instanceof Error ? err.message : String(err)}`);
                failures += 1; continue;
            }
        }

        if (trace === null) { failures += 1; continue; }

        const elapsedMs = Date.now() - startedAt;
        const tracePath = join(TRACES_DIR, `${c.id}.json`);
        writeFileSync(tracePath, JSON.stringify(trace, null, 2));
        // eslint-disable-next-line no-console
        console.log(JSON.stringify({
            msg: 'eval:record', case_id: c.id, kind: r.kind, elapsed_ms: elapsedMs,
            citations: trace.citations?.length ?? 0,
            answer_chars: trace.answer?.length ?? 0,
            validation_errors: trace.extractions?.[0]?.validation_errors?.length ?? 0,
        }));
    }

    if (failures > 0) {
        // eslint-disable-next-line no-console
        console.error(`eval:record: ${failures} case(s) failed`);
        process.exit(1);
    }
}

main(process.argv.slice(2)).catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.error(JSON.stringify({
        msg: 'eval:record fatal',
        error: err instanceof Error ? err.message : String(err),
    }));
    process.exit(1);
});
