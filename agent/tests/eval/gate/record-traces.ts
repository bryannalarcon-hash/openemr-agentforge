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

interface RecordableCase extends EvalCase {
    /** What to drive: PDF/image-bytes-based extraction. Chat-based
     *  recording will arrive in a follow-up; the cost-impact of
     *  a single chat turn (LLM + tools + verifier) is ~5× a single
     *  /extract call. */
    record: {
        kind: 'extract';
        /** Plain text lines rendered into a hand-rolled PDF fixture. */
        pdf_lines: string[];
        /** doc_type matching the extraction schema. */
        doc_type: 'lab_pdf' | 'intake_form' | 'medication_list';
        /** Patient FHIR UUID — must match the JWT sub claim. */
        patient_id: string;
        /** Any string is fine; written into pending_extraction citations. */
        document_id: string;
    };
}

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
    for (const f of readdirSync(CASES_DIR).sort()) {
        if (!f.startsWith('rec-') || !f.endsWith('.json')) continue;
        if (filter && !f.includes(filter)) continue;
        const raw = JSON.parse(readFileSync(join(CASES_DIR, f), 'utf8')) as RecordableCase;
        if (!raw.record || raw.record.kind !== 'extract') {
            // eslint-disable-next-line no-console
            console.warn(`[skip] ${raw.id}: missing or unsupported \`record\` block`);
            continue;
        }
        out.push(raw);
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

    for (const c of cases) {
        const r = c.record;
        const pdfBytes = buildTextPdf(r.pdf_lines);
        const fixturePath = join(tmp, `${c.id}.pdf`);
        writeFileSync(fixturePath, pdfBytes);

        // For doc-type that benefits from image-block routing (intake
        // forms scanned as PNGs), render a PNG via pdftoppm. Smoke test
        // does the same; this keeps the recorded distribution honest.
        let bytesToSend = pdfBytes;
        if (r.doc_type === 'intake_form') {
            const pngBase = fixturePath.replace(/\.pdf$/, '');
            const rr = spawnSync('pdftoppm', ['-png', '-r', '150', fixturePath, pngBase], { encoding: 'utf-8' });
            if (rr.status === 0) {
                bytesToSend = readFileSync(`${pngBase}-1.png`);
            } else {
                // eslint-disable-next-line no-console
                console.warn(`[${c.id}] pdftoppm failed; falling back to PDF (${rr.stderr})`);
            }
        }

        const startedAt = Date.now();
        const body = await callExtract(r.patient_id, r.doc_type, r.document_id, bytesToSend);
        const elapsedMs = Date.now() - startedAt;
        if (body.status !== 'ok') {
            // eslint-disable-next-line no-console
            console.error(`[${c.id}] extract failed: ${JSON.stringify(body).slice(0, 240)}`);
            failures += 1;
            continue;
        }

        const trace = extractionToTrace(body, r.doc_type);
        const tracePath = join(TRACES_DIR, `${c.id}.json`);
        writeFileSync(tracePath, JSON.stringify(trace, null, 2));
        // eslint-disable-next-line no-console
        console.log(JSON.stringify({
            msg: 'eval:record', case_id: c.id, elapsed_ms: elapsedMs,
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
