/**
 * Citation Finder sub-agent.
 *
 * Job: turn `[claim:N]` markers in a supervisor-produced draft into
 * source-backed citations. Reads the draft, runs a single hybrid RAG
 * search over the corpus (and any accepted-doc context the supervisor
 * passed in), then asks a single Haiku LLM call to map each marker to
 * the best supporting chunk (or `null` for "no support found").
 *
 * Trace shape:
 *   subagent.citation_finder              (tracer.span)
 *     rag.search                          (tracer.span — see rag/subsystem.ts)
 *       rag.embed                         (generation)
 *       rag.rerank                        (generation)
 *     citation_finder.attach              (generation)
 *
 * Failure modes — none are fatal. The supervisor still ships the draft
 * even if citation_finder degrades:
 *
 *   - Retriever is null (no Voyage / pg URL): return the draft unchanged.
 *     The chips render as plain text without citation links; judge_b
 *     marks any FHIR citations the LLM included.
 *   - RAG returns zero chunks: return the draft unchanged.
 *   - Haiku call throws or returns malformed JSON: fall back to
 *     "no citation per marker" (markers stay in the answer text;
 *     judge_b sees no citations to verify).
 *
 * @package   AgentForge
 */

import type { Citation, FinalAnswer } from '../types/citations.ts';
import type { AttachedDocRef } from '../types/orchestrator.ts';
import type { LlmTracer } from '../types/observability.ts';
import type { ToolContext } from '../types/tools.ts';
import type { Retriever, RetrievedChunk } from '../rag/retriever.ts';
import type { AnthropicMessages } from '../observability/llm-middleware.ts';

const DEFAULT_MODEL = 'claude-haiku-4-5-20251001';
const DEFAULT_MAX_CHUNKS = 8;
const DEFAULT_MAX_TOKENS = 1024;

export interface CitationFinderArgs {
    readonly draft: FinalAnswer;
    readonly ctx: ToolContext;
    readonly acceptedDocIds: ReadonlyArray<string>;
    /**
     * Attached docs with metadata (filename + doc type). Plan §6 Group B Δ6.
     * Used to backfill `source_doc_name` on document citations that the
     * answerer LLM emitted without it. Optional — when absent the finder
     * skips the backfill step (older traces, tests, or supervisor variants
     * that don't pass it).
     */
    readonly attachedDocs?: ReadonlyArray<AttachedDocRef>;
}

export interface CitationFinder {
    attach(args: CitationFinderArgs): Promise<FinalAnswer>;
}

export interface BuildCitationFinderDeps {
    readonly retriever: Retriever | null;
    readonly tracer: LlmTracer;
    readonly anthropic: AnthropicMessages;
    readonly model?: string;
    readonly maxChunks?: number;
}

interface ClaimMarker {
    readonly index: number;        // 1-based as written in the draft
    readonly context: string;      // surrounding sentence (search query)
}

/** Locate `[claim:N]` markers and pull a sentence-sized context around each. */
export function parseClaimMarkers(answer: string): ClaimMarker[] {
    const markers: ClaimMarker[] = [];
    const re = /\[claim:(\d+)\]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(answer)) !== null) {
        const idxStr = m[1];
        const offset = m.index;
        if (idxStr === undefined) continue;
        const claimIdx = parseInt(idxStr, 10);
        if (!Number.isFinite(claimIdx) || claimIdx <= 0) continue;
        const context = sentenceAround(answer, offset);
        markers.push({ index: claimIdx, context });
    }
    return markers;
}

function sentenceAround(text: string, offset: number): string {
    // Walk back to the previous sentence terminator (or start).
    let start = 0;
    for (let i = offset - 1; i >= 0; i -= 1) {
        const ch = text[i];
        if (ch === '.' || ch === '!' || ch === '?' || ch === '\n') {
            start = i + 1;
            break;
        }
    }
    // Walk forward to the next terminator.
    let end = text.length;
    for (let i = offset; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '.' || ch === '!' || ch === '?' || ch === '\n') {
            end = i + 1;
            break;
        }
    }
    return text.slice(start, end).replace(/\[claim:\d+\]/g, '').trim();
}

interface ChunkPick {
    /** 1-based claim index from the draft. */
    readonly claim: number;
    /** chunk_id chosen, or null if "no support". */
    readonly chunk_id: string | null;
    /** Verbatim quote the LLM used to support its choice (≤ 240 chars). */
    readonly quote?: string;
}

/** Strip a JSON code fence if Haiku wraps its output in markdown. */
function unwrapJson(s: string): string {
    const fenced = /^\s*```(?:json)?\s*\n([\s\S]*?)\n```\s*$/.exec(s);
    if (fenced && fenced[1] !== undefined) return fenced[1];
    return s.trim();
}

function tryParsePicks(text: string): ChunkPick[] {
    let parsed: unknown;
    try {
        parsed = JSON.parse(unwrapJson(text));
    } catch {
        return [];
    }
    if (typeof parsed !== 'object' || parsed === null) return [];
    const obj = parsed as Record<string, unknown>;
    const arr = Array.isArray(obj['picks']) ? (obj['picks'] as unknown[]) : null;
    if (!arr) return [];
    const out: ChunkPick[] = [];
    for (const item of arr) {
        if (typeof item !== 'object' || item === null) continue;
        const it = item as Record<string, unknown>;
        const claim = typeof it['claim'] === 'number' ? (it['claim'] as number) : NaN;
        const chunkId = typeof it['chunk_id'] === 'string'
            ? (it['chunk_id'] as string)
            : it['chunk_id'] === null
                ? null
                : undefined;
        if (!Number.isFinite(claim) || chunkId === undefined) continue;
        const pick: ChunkPick = { claim, chunk_id: chunkId };
        if (typeof it['quote'] === 'string') {
            (pick as { quote?: string }).quote = (it['quote'] as string).slice(0, 240);
        }
        out.push(pick);
    }
    return out;
}

function buildLlmPrompt(
    answer: string,
    markers: ReadonlyArray<ClaimMarker>,
    chunks: ReadonlyArray<RetrievedChunk>,
): { system: string; user: string } {
    const system = [
        'You are a citation matcher for clinical guidelines.',
        'You will receive a clinician-facing draft answer with [claim:N] markers',
        'and a list of guideline excerpts retrieved by RAG. For each marker, pick',
        'the chunk_id of the excerpt that best supports the claim, or null if no',
        'excerpt clearly supports it. Do NOT invent chunk_ids.',
        '',
        'Return ONLY a JSON object of this shape (no prose, no code fence):',
        '{ "picks": [ { "claim": 1, "chunk_id": "uspstf-statin-2022:recommendation-summary:0", "quote": "..." }, ... ] }',
        '',
        'Rules:',
        '- One entry per [claim:N] marker, in order.',
        '- chunk_id MUST be one of the listed chunk_ids, or null.',
        '- quote MUST be a verbatim phrase from the chosen chunk (≤ 240 chars).',
        '- Be conservative: when in doubt, prefer null over a weak match.',
    ].join('\n');

    const claimsBlock = markers
        .map((m) => `[claim:${m.index}] context: ${m.context.slice(0, 240)}`)
        .join('\n');

    const chunksBlock = chunks
        .map((c, i) => `Chunk #${i} chunk_id=${c.chunk_id} (section=${c.section})\n${c.text.slice(0, 600)}`)
        .join('\n\n');

    const user = [
        'Draft answer (with markers):',
        answer,
        '',
        'Claims to cite:',
        claimsBlock,
        '',
        'Available guideline chunks:',
        chunksBlock,
    ].join('\n');

    return { system, user };
}

/**
 * Build a citation_finder. Behavior:
 *   1. tracer.span('subagent.citation_finder', …) wraps the entire run.
 *   2. Inside, retriever.retrieve(...) creates a `rag.search` span with
 *      `rag.embed` + `rag.rerank` generations underneath.
 *   3. A single Haiku call records `citation_finder.attach` as a generation.
 *   4. The returned answer carries a citations[] populated for every
 *      claim the LLM matched; failed/unsupported claims are silently
 *      dropped here and surface as <unverified> via judge_b later.
 */
export function buildCitationFinder(deps: BuildCitationFinderDeps): CitationFinder {
    const model = deps.model ?? DEFAULT_MODEL;
    const maxChunks = deps.maxChunks ?? DEFAULT_MAX_CHUNKS;

    return {
        async attach({ draft, acceptedDocIds, attachedDocs }: CitationFinderArgs): Promise<FinalAnswer> {
            return deps.tracer.span(
                'subagent.citation_finder',
                async (span) => {
                    // Plan §6 Group B Δ6: backfill source_doc_name on
                    // existing document citations from the conversation's
                    // attached-docs map. Done unconditionally (even when
                    // there are no [claim:N] markers or the retriever is
                    // disabled) so a chat that consists entirely of
                    // attached-doc-driven facts still gets correct chip
                    // labels. The map is keyed by documentId; we only
                    // backfill when the draft citation lacks the field.
                    const draftCitations = backfillSourceDocName(draft.citations, attachedDocs);
                    const draftWithNames: FinalAnswer = draftCitations === draft.citations
                        ? draft
                        : { ...draft, citations: [...draftCitations] };

                    const markers = parseClaimMarkers(draftWithNames.answer);
                    span.setAttribute('claimCount', markers.length);
                    span.setAttribute('acceptedDocIds', acceptedDocIds.length);
                    span.setAttribute('retrieverEnabled', deps.retriever !== null);

                    if (markers.length === 0) {
                        span.setStatus('ok');
                        return draftWithNames; // Nothing to attach.
                    }
                    if (deps.retriever === null) {
                        span.setStatus('ok', 'retriever_disabled');
                        return draftWithNames; // Degrade: no corpus, no citations.
                    }

                    // 1. Single hybrid retrieve over the union of marker contexts.
                    // The corpus is small (~50 chunks); top-k=8 covers the common
                    // case of a 2- or 3-claim answer with one chunk per claim.
                    const queryText = markers.map((m) => m.context).join(' ');
                    const { chunks } = await deps.retriever.retrieve({
                        query: queryText,
                        k: maxChunks,
                    });
                    if (chunks.length === 0) {
                        span.setStatus('ok', 'no_chunks_retrieved');
                        return draftWithNames;
                    }

                    // 2. Single LLM call to map markers → chunks.
                    const { system, user } = buildLlmPrompt(draft.answer, markers, chunks);
                    let picks: ChunkPick[] = [];
                    let inputTokens = Math.ceil((system.length + user.length) / 4);
                    let outputTokens = 0;
                    try {
                        const response = await deps.tracer.generationFrame(
                            {
                                name: 'citation_finder.attach',
                                model,
                                input: { systemChars: system.length, userChars: user.length, claimCount: markers.length, chunkCount: chunks.length },
                                output: 'pending',
                                inputTokens,
                                outputTokens: 0,
                            },
                            async () => deps.anthropic.create({
                                model,
                                max_tokens: DEFAULT_MAX_TOKENS,
                                system,
                                messages: [{ role: 'user', content: user }],
                            }),
                        );
                        const blocks = response.content as Array<{ type: string; text?: string }>;
                        const text = blocks
                            .filter((b) => b.type === 'text')
                            .map((b) => b.text ?? '')
                            .join('\n');
                        picks = tryParsePicks(text);
                        inputTokens = response.usage.input_tokens;
                        outputTokens = response.usage.output_tokens;
                    } catch (err) {
                        span.setStatus('error', err instanceof Error ? err.message : 'attach_failed');
                        return draftWithNames;
                    }

                    // 3. Build citations from picks.
                    //
                    // Q5 Part A: every marker MUST end up with a citation,
                    // so a chip renders for every cite-able claim. Real
                    // picks with a known chunk_id flow through unchanged;
                    // null picks (or markers the LLM omitted entirely from
                    // picks[]) get a synthetic stub with
                    // resourceId='unsourced' + verified=false + a label
                    // panel.js renders as an amber-warning chip. Without
                    // this the marker disappeared silently — no chip, no
                    // signal that the prose carried an unsourced claim.
                    const chunkById = new Map<string, RetrievedChunk>();
                    for (const c of chunks) chunkById.set(c.chunk_id, c);

                    const pickByClaim = new Map<number, ChunkPick>();
                    for (const p of picks) pickByClaim.set(p.claim, p);

                    const newCitations: Citation[] = [...draftWithNames.citations];
                    for (const marker of markers) {
                        const pick = pickByClaim.get(marker.index);
                        const chunk = pick && pick.chunk_id !== null
                            ? chunkById.get(pick.chunk_id)
                            : undefined;
                        if (chunk && pick) {
                            // Real grounded citation — reuse the chunk's
                            // baked citation shape; overlay the marker's
                            // surrounding sentence as the claim text so
                            // the chip hover matches what the user sees.
                            const cite: Citation = {
                                ...chunk.citation,
                                claim: marker.context.slice(0, 240),
                            };
                            if (pick.quote !== undefined) {
                                cite.quote_or_value = pick.quote;
                            }
                            newCitations.push(cite);
                            continue;
                        }
                        // Stub for an unsourced marker. resourceId='unsourced'
                        // is the sentinel judge_b uses to skip its
                        // per-citation LLM round-trip — these are already
                        // verified=false at synthesis time.
                        newCitations.push({
                            resourceType: 'Guideline',
                            resourceId: 'unsourced',
                            claim: marker.context.slice(0, 240),
                            source_type: 'guideline',
                            verified: false,
                            label: '<no supporting source found>',
                        });
                    }

                    span.setAttribute('citationsAttached', newCitations.length - draftWithNames.citations.length);
                    span.setAttribute('inputTokens', inputTokens);
                    span.setAttribute('outputTokens', outputTokens);
                    // Surface markers that did NOT get a citation. These
                    // are the ones the user-facing UI silently drops, so
                    // judge_b never sees them as "unverified" — they
                    // just disappear. Without this attribute the only
                    // observability signal that a claim was unsupported
                    // was citationsAttached < claimCount.
                    const matchedClaims = new Set<number>();
                    for (const pick of picks) {
                        if (pick.chunk_id !== null && chunkById.has(pick.chunk_id)) {
                            matchedClaims.add(pick.claim);
                        }
                    }
                    const unmatchedClaims: number[] = [];
                    for (const m of markers) {
                        if (!matchedClaims.has(m.index)) unmatchedClaims.push(m.index);
                    }
                    span.setAttribute('unmatchedClaimCount', unmatchedClaims.length);
                    if (unmatchedClaims.length > 0) {
                        span.setAttribute('unmatchedClaims', unmatchedClaims);
                    }
                    span.setStatus('ok');

                    return {
                        ...draftWithNames,
                        citations: newCitations,
                    };
                },
            );
        },
    };
}

/** Patch `source_doc_name` on document citations whose resourceId matches
 *  an attached doc. Returns the same array reference when no patches were
 *  applied so the caller can detect a no-op (object identity comparison).
 *  Plan §6 Group B Δ6. */
function backfillSourceDocName(
    citations: ReadonlyArray<Citation>,
    attachedDocs: ReadonlyArray<AttachedDocRef> | undefined,
): ReadonlyArray<Citation> {
    if (!attachedDocs || attachedDocs.length === 0) return citations;
    const nameById = new Map<string, string>();
    for (const ref of attachedDocs) {
        if (ref.name && ref.name.length > 0) {
            nameById.set(ref.documentId, ref.name);
        }
    }
    if (nameById.size === 0) return citations;
    let patched = false;
    const out: Citation[] = citations.map((c) => {
        if (c.source_type !== 'document') return c;
        if (c.source_doc_name && c.source_doc_name.length > 0) return c;
        const name = nameById.get(c.resourceId);
        if (!name) return c;
        patched = true;
        return { ...c, source_doc_name: name };
    });
    return patched ? out : citations;
}

/** Count [claim:N] markers in an answer string. */
export function countClaimMarkers(answer: string): number {
    return parseClaimMarkers(answer).length;
}
