/**
 * Judge B sub-agent — stub for T2 wiring.
 *
 * The full implementation arrives in T4:
 *   - For each citation in the supervisor's final answer:
 *     - Re-fetch the source (RAG chunk for guideline; FHIR resource for
 *       fhir; uploaded doc for document).
 *     - Haiku judge: "Given this quote, does it appear in this source?"
 *       → { verified: bool, reason }.
 *   - Failed citations are RELABELED `<unverified>` rather than dropped.
 *     The user still sees the answer; the unverified chips render with
 *     a warning glyph.
 *
 * Trace shape (parented to tool.submit_final_answer):
 *   subagent.judge_b                       (tracer.span)
 *     judge_b.fetch_source                 (tracer.span — once per citation)
 *     judge_b.verdict                      (generation — once per citation)
 *
 * For T2 the stub returns the answer unchanged after opening the span.
 *
 * @package   AgentForge
 */

import type { FinalAnswer } from '../types/citations.ts';
import type { LlmTracer } from '../types/observability.ts';
import type { ToolContext } from '../types/tools.ts';
import type { Retriever } from '../rag/retriever.ts';
import type { AnthropicMessages } from '../observability/llm-middleware.ts';

export interface JudgeBArgs {
    readonly answer: FinalAnswer;
    readonly ctx: ToolContext;
    /** Failures recorded by the existing class-A/B/C verifier; Judge B
     *  uses these to relabel pre-failed citations even when its own
     *  source-fetch succeeds. */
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

/**
 * T2 stub: returns the answer unchanged after opening the
 * `subagent.judge_b` span so the trace shape is testable. T4 replaces
 * this with the real per-citation source-fetch + LLM verdict loop.
 */
export function buildJudgeB(deps: BuildJudgeBDeps): JudgeB {
    return {
        async verify({ answer }: JudgeBArgs): Promise<FinalAnswer> {
            return deps.tracer.span(
                'subagent.judge_b',
                async (span) => {
                    span.setAttribute('citationCount', answer.citations.length);
                    span.setStatus('ok');
                    // TODO(T4): per-citation source fetch + Haiku verdict.
                    return answer;
                },
            );
        },
    };
}
