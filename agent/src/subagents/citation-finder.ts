/**
 * Citation Finder sub-agent — stub for T2 wiring.
 *
 * The full implementation arrives in T3:
 *   - For each `[claim:N]` marker in the draft answer, run RAG search
 *     over the corpus + accepted-doc summaries (two indexes, search
 *     both).
 *   - Haiku LLM picks the best chunk per claim → citation tuple.
 *   - Returns the answer with the markers replaced/expanded and a
 *     citations[] array populated for each verified claim.
 *
 * Trace shape:
 *   subagent.citation_finder              (tracer.span)
 *     rag.search                          (tracer.span — see rag/subsystem.ts)
 *       rag.embed                         (generation)
 *       rag.rerank                        (generation)
 *     citation_finder.attach              (generation)
 *
 * For T2 the stub returns the draft unchanged so the supervisor wire-up
 * can be exercised end-to-end before the LLM-attach logic lands.
 *
 * @package   AgentForge
 */

import type { FinalAnswer } from '../types/citations.ts';
import type { LlmTracer } from '../types/observability.ts';
import type { ToolContext } from '../types/tools.ts';
import type { Retriever } from '../rag/retriever.ts';
import type { AnthropicMessages } from '../observability/llm-middleware.ts';

export interface CitationFinderArgs {
    readonly draft: FinalAnswer;
    readonly ctx: ToolContext;
    readonly acceptedDocIds: ReadonlyArray<string>;
}

export interface CitationFinder {
    attach(args: CitationFinderArgs): Promise<FinalAnswer>;
}

export interface BuildCitationFinderDeps {
    readonly retriever: Retriever | null;
    readonly tracer: LlmTracer;
    readonly anthropic: AnthropicMessages;
    readonly model?: string;
}

/**
 * T2 stub: returns the draft unchanged after opening the
 * `subagent.citation_finder` span so the trace shape is testable.
 * T3 replaces this with the real per-claim RAG + LLM-attach loop.
 */
export function buildCitationFinder(deps: BuildCitationFinderDeps): CitationFinder {
    return {
        async attach({ draft }: CitationFinderArgs): Promise<FinalAnswer> {
            return deps.tracer.span(
                'subagent.citation_finder',
                async (span) => {
                    span.setAttribute('claimCount', countClaimMarkers(draft.answer));
                    span.setAttribute('acceptedDocIds', 0);
                    span.setAttribute('retrieverEnabled', deps.retriever !== null);
                    span.setStatus('ok');
                    // TODO(T3): per-claim RAG search + Haiku attach.
                    return draft;
                },
            );
        },
    };
}

/** Count [claim:N] markers in an answer string. */
export function countClaimMarkers(answer: string): number {
    const matches = answer.match(/\[claim:\d+\]/g);
    return matches ? matches.length : 0;
}
