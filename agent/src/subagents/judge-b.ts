/**
 * Judge B sub-agent.
 *
 * Triggered when the supervisor's `tool.submit_final_answer` resolves.
 * Per-citation verification of the supervisor's final answer:
 *
 *   - source_type='fhir':       relabel as <unverified> if Class A/B/C
 *                               (the existing verifier inside SFA) already
 *                               failed for this citation.
 *   - source_type='guideline':  re-fetch the source chunk via the RAG
 *                               retriever and run a Haiku judge: "given
 *                               this quote, does it appear in this
 *                               source chunk?". Relabel on no.
 *   - source_type='document':   shape check via class-document. Quote-vs-
 *                               source check is deferred (no
 *                               ExtractionSessionStore reference here;
 *                               see W2_ARCHITECTURE.md §5.2).
 *
 * Failures NEVER throw — they relabel `verified: false, label: '<unverified>'`
 * so the user still sees the answer. The clickable-citation UI renders
 * unverified chips with a warning glyph.
 *
 * Trace shape (parented to tool.submit_final_answer):
 *   subagent.judge_b                    (tracer.span)
 *     judge_b.fetch_source              (per guideline citation)
 *     judge_b.verdict                   (per guideline citation; generation)
 *
 * @package   AgentForge
 */

import type { Citation, FinalAnswer } from '../types/citations.ts';
import type { LlmTracer } from '../types/observability.ts';
import type { ToolContext } from '../types/tools.ts';
import type { Retriever } from '../rag/retriever.ts';
import type { AnthropicMessages } from '../observability/llm-middleware.ts';

import { verifyClassDocument } from '../verify/class-document.ts';
import { verifyClassGuideline } from '../verify/class-guideline.ts';
import {
    type JudgeBReason,
    tallyReasons,
} from '../verify/verify-reason.ts';

const DEFAULT_MODEL = 'claude-haiku-4-5-20251001';
const DEFAULT_MAX_TOKENS = 256;
const UNVERIFIED_LABEL = '<unverified>';

export interface JudgeBArgs {
    readonly answer: FinalAnswer;
    readonly ctx: ToolContext;
    /** Failures recorded by the existing class-A/B/C verifier (inside SFA);
     *  Judge B uses these to relabel pre-failed citations. */
    readonly verifierFailures: ReadonlyArray<unknown>;
}

export interface JudgeB {
    verify(args: JudgeBArgs): Promise<FinalAnswer>;
}

export interface BuildJudgeBDeps {
    readonly retriever: Retriever | null;
    readonly tracer: LlmTracer;
    readonly anthropic: AnthropicMessages;
    readonly model?: string;
}

/** Pull the verifier's failed (resource_type, resource_id) pairs into a
 *  set for fast lookup. Matches DefaultVerifier.verify failure shape. */
function failedKeysFromVerifier(failures: ReadonlyArray<unknown>): Set<string> {
    const out = new Set<string>();
    for (const f of failures) {
        if (typeof f !== 'object' || f === null) continue;
        const c = (f as { citation?: unknown }).citation;
        if (typeof c !== 'object' || c === null) continue;
        const cc = c as Record<string, unknown>;
        const rt = cc['resourceType'] ?? cc['resource_type'];
        const ri = cc['resourceId'] ?? cc['resource_id'];
        if (typeof rt === 'string' && typeof ri === 'string') {
            out.add(`${rt}/${ri}`);
        }
    }
    return out;
}

interface JudgeVerdict {
    readonly verified: boolean;
    readonly reason?: string;
}

function unwrapJson(s: string): string {
    const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(s);
    if (fenced && fenced[1] !== undefined) return fenced[1];
    return s.trim();
}

function tryParseVerdict(text: string): JudgeVerdict | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(unwrapJson(text));
    } catch {
        return null;
    }
    if (typeof parsed !== 'object' || parsed === null) return null;
    const o = parsed as Record<string, unknown>;
    if (typeof o['verified'] !== 'boolean') return null;
    const v: JudgeVerdict = { verified: o['verified'] };
    if (typeof o['reason'] === 'string') (v as { reason?: string }).reason = o['reason'];
    return v;
}

/**
 * Run a Haiku judge: given a citation's claim + quote, and a fresh
 * fetch of the source text, decide whether the quote appears in the
 * source. Cheap, conservative, and rate-limited by the per-citation
 * generation that wraps it.
 */
async function judgeQuoteAgainstSource(
    deps: BuildJudgeBDeps,
    args: { citation: Citation; sourceText: string },
): Promise<JudgeVerdict> {
    const { citation, sourceText } = args;
    const quote = citation.quote_or_value ?? '';
    const claim = citation.claim ?? '';
    const system = [
        'You verify clinical citations against guideline source text. Decide',
        'whether the QUOTE actually appears in the SOURCE and SUPPORTS the CLAIM.',
        'Be conservative: prefer false on doubt.',
        '',
        'Return ONLY a JSON object: {"verified": true|false, "reason": "<thorough explanation>"}.',
        '',
        'reason rules — these are non-negotiable:',
        '- 1–3 sentences. Be thorough about WHY the quote is or is not',
        '  supported by the source. Cite the structural reason (e.g.',
        '  "the quote does not appear verbatim in the source", or "the',
        '  source discusses A1c targets in non-pregnant adults but the',
        '  claim generalizes to pregnancy, which the source does not',
        '  address").',
        '- NEVER include patient-identifying information (PHI). The CLAIM',
        '  text may carry phrasing like "the patient" — refer to it that',
        '  way; do NOT echo names, DOB, MRN, addresses, phones, emails,',
        '  or specific age+sex combos. Refer to clinical concepts and',
        '  codes generically (e.g. "an A1c value", "the medication',
        '  lisinopril") — those are not PHI; identifiers and demographics',
        '  are.',
    ].join('\n');
    const user = [
        `CLAIM: ${claim.slice(0, 480)}`,
        `QUOTE: ${quote.slice(0, 480)}`,
        '',
        'SOURCE:',
        sourceText.slice(0, 1600),
    ].join('\n');

    // Use leaf recordGeneration (NOT generationFrame) so we can set the
    // verdict + reason on the output payload AFTER parsing. The previous
    // generationFrame path opened with output:'pending' and never updated
    // it — Langfuse showed the call but not the verdict, hiding WHY a
    // chip went unverified. Mirrors eval/judge.ts's pattern.
    const startTime = new Date();
    let response;
    try {
        response = await deps.anthropic.create({
            model: deps.model ?? DEFAULT_MODEL,
            max_tokens: DEFAULT_MAX_TOKENS,
            system,
            messages: [{ role: 'user', content: user }],
        });
    } catch (err) {
        // Record the failed call before bailing, so the trace still
        // shows the attempt.
        if (deps.tracer) {
            try {
                deps.tracer.recordGeneration({
                    name: 'judge_b.verdict',
                    model: deps.model ?? DEFAULT_MODEL,
                    input: { systemChars: system.length, userChars: user.length },
                    output: { verified: false, reason: 'judge_call_failed' },
                    inputTokens: Math.ceil((system.length + user.length) / 4),
                    outputTokens: 0,
                    startTime,
                });
            } catch {
                /* tracer is best-effort; never let it break verification */
            }
        }
        return { verified: false, reason: err instanceof Error ? err.message : 'judge_call_failed' };
    }

    const text = (response.content as Array<{ type: string; text?: string }>)
        .filter((b) => b.type === 'text')
        .map((b) => b.text ?? '')
        .join('\n');
    const verdict = tryParseVerdict(text);
    const responseAny = response as unknown as {
        usage?: { input_tokens?: number; output_tokens?: number };
    };
    const inputTokens = responseAny.usage?.input_tokens ?? Math.ceil((system.length + user.length) / 4);
    const outputTokens = responseAny.usage?.output_tokens ?? 0;
    const finalVerdict: JudgeVerdict = verdict ?? { verified: false, reason: 'verdict_unparseable' };

    if (deps.tracer) {
        try {
            deps.tracer.recordGeneration({
                name: 'judge_b.verdict',
                model: deps.model ?? DEFAULT_MODEL,
                input: { systemChars: system.length, userChars: user.length },
                output: {
                    verified: finalVerdict.verified,
                    ...(finalVerdict.reason !== undefined ? { reason: finalVerdict.reason } : {}),
                },
                inputTokens,
                outputTokens,
                startTime,
            });
        } catch {
            /* tracer is best-effort; never let it break verification */
        }
    }
    return finalVerdict;
}

/**
 * Fetch the source text for a guideline citation by chunk_id. Uses the
 * RAG retriever's hybridSearch with the chunk_id as the query — the
 * sparse (BM25) side will surface the exact chunk for any non-trivial
 * id. Wrapped in `judge_b.fetch_source` span so latency is visible.
 *
 * Returns null when the chunk can't be found OR retriever is null.
 */
async function fetchGuidelineSource(
    deps: BuildJudgeBDeps,
    citation: Citation,
): Promise<string | null> {
    if (deps.retriever === null) return null;
    const chunkId = citation.field_or_chunk_id;
    if (!chunkId) return null;
    return deps.tracer.span(
        'judge_b.fetch_source',
        async (span) => {
            span.setAttribute('chunkId', chunkId);
            try {
                // Hybrid search with the chunk_id surfaces the chunk via
                // the sparse path; the rerank then keeps the top match.
                const { chunks } = await deps.retriever!.retrieve({
                    query: chunkId,
                    k: 1,
                });
                const chunk = chunks.find((c) => c.chunk_id === chunkId) ?? chunks[0];
                if (!chunk) {
                    span.setStatus('error', 'chunk_not_found');
                    return null;
                }
                span.setStatus('ok');
                return chunk.text;
            } catch (err) {
                span.setStatus('error', err instanceof Error ? err.message : 'fetch_failed');
                return null;
            }
        },
    );
}

function relabel(c: Citation, label: string): Citation {
    return { ...c, verified: false, label };
}

function markVerified(c: Citation): Citation {
    return { ...c, verified: true };
}

/**
 * Build a judge_b. The returned `verify()` mutates the answer's
 * citations[] in-place by replacing each with an annotated copy.
 */
export function buildJudgeB(deps: BuildJudgeBDeps): JudgeB {
    return {
        async verify({ answer, verifierFailures }: JudgeBArgs): Promise<FinalAnswer> {
            return deps.tracer.span(
                'subagent.judge_b',
                async (span) => {
                    span.setAttribute('citationCount', answer.citations.length);

                    if (answer.citations.length === 0) {
                        span.setStatus('ok');
                        return answer;
                    }

                    const failedFhir = failedKeysFromVerifier(verifierFailures);

                    const annotated: Citation[] = [];
                    const perCitationReasons: JudgeBReason[] = [];
                    let unverifiedCount = 0;
                    for (const c of answer.citations) {
                        const sourceType = c.source_type ?? 'fhir';
                        let reason: JudgeBReason;
                        // Q5 Part A — synthetic stub from citation_finder
                        // (no real source backed the marker). Already
                        // verified=false with its own label; don't run the
                        // shape check (would relabel '<unverified>' and lose
                        // the human-readable '<no supporting source found>'),
                        // and don't pay a judge LLM round-trip — there's
                        // nothing to judge against.
                        if (c.resourceId === 'unsourced') {
                            annotated.push({ ...c, verified: false });
                            unverifiedCount += 1;
                            reason = 'guideline_source_not_found';
                            perCitationReasons.push(reason);
                            // Same observability shape as other failures so
                            // a grader can filter on verifyReason.
                            const child = span.startChild('judge_b.classify', {
                                verifyReason: reason,
                                resourceType: c.resourceType,
                            });
                            child.setStatus('error', `verify-fail:${reason}`);
                            child.end();
                            continue;
                        }
                        if (sourceType === 'fhir') {
                            const key = `${c.resourceType}/${c.resourceId}`;
                            if (failedFhir.has(key)) {
                                annotated.push(relabel(c, UNVERIFIED_LABEL));
                                unverifiedCount += 1;
                                reason = 'fhir_class_failed';
                            } else {
                                annotated.push(markVerified(c));
                                reason = 'verified';
                            }
                        } else if (sourceType === 'document') {
                            const r = verifyClassDocument({ citation: c });
                            if (!r.pass) {
                                annotated.push(relabel(c, UNVERIFIED_LABEL));
                                unverifiedCount += 1;
                                reason = 'document_shape_failed';
                            } else {
                                annotated.push(markVerified(c));
                                reason = 'verified';
                            }
                        } else {
                            // sourceType === 'guideline'
                            const shape = verifyClassGuideline({ citation: c });
                            if (!shape.pass) {
                                annotated.push(relabel(c, UNVERIFIED_LABEL));
                                unverifiedCount += 1;
                                reason = 'guideline_shape_failed';
                            } else {
                                const sourceText = await fetchGuidelineSource(deps, c);
                                if (sourceText === null) {
                                    annotated.push(relabel(c, UNVERIFIED_LABEL));
                                    unverifiedCount += 1;
                                    reason = 'guideline_source_not_found';
                                } else {
                                    const verdict = await judgeQuoteAgainstSource(deps, {
                                        citation: c,
                                        sourceText,
                                    });
                                    if (verdict.verified) {
                                        annotated.push(markVerified(c));
                                        reason = 'verified';
                                    } else {
                                        annotated.push(relabel(c, UNVERIFIED_LABEL));
                                        unverifiedCount += 1;
                                        reason = 'guideline_judge_disagreed';
                                    }
                                }
                            }
                        }
                        perCitationReasons.push(reason);
                        // Per-citation child span so a Langfuse user can drill
                        // into "claim N was unverified because guideline_source_not_found"
                        // instead of seeing a single aggregate count. The
                        // span has no body work — it's an observability-only
                        // marker — so it ends immediately after attributes.
                        if (reason !== 'verified') {
                            const child = span.startChild('judge_b.classify', {
                                verifyReason: reason,
                                resourceType: c.resourceType,
                            });
                            child.setStatus('error', `verify-fail:${reason}`);
                            child.end();
                        }
                    }

                    // Aggregate tally on the parent so a grader sees the
                    // distribution at a glance: e.g. {guideline_source_not_found: 2,
                    // guideline_judge_disagreed: 1}. Excludes the 'verified'
                    // bucket (only failure reasons matter for telemetry).
                    const failureReasons = perCitationReasons.filter((r) => r !== 'verified');
                    if (failureReasons.length > 0) {
                        span.setAttribute('unverifiedReasons', tallyReasons(failureReasons));
                    }
                    span.setAttribute('unverifiedCount', unverifiedCount);
                    span.setStatus('ok');
                    return { ...answer, citations: annotated };
                },
            );
        },
    };
}
