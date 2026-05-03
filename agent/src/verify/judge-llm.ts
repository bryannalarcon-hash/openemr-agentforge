/**
 * Production JudgeLlm for the verification layer. Wraps Anthropic's Haiku
 * with a clinical-claim-verification system prompt.
 *
 * Note: the eval harness ships its own `HaikuJudgeLlm` in
 * `src/eval/judge.ts`. The eval-side judge is general-purpose ("does this
 * output match this expected shape?"). The verification-side judge is
 * specialized to the chart-grounding task ("do these FHIR resources support
 * this clinical claim?"). Both implement the same `JudgeLlm` interface and
 * share the parsing + transport logic — we delegate to the eval-harness
 * class with a custom system prompt, rather than duplicating the JSON-parse
 * and Anthropic-SDK plumbing.
 *
 * @package   AgentForge
 */

import { HaikuJudgeLlm as EvalHaikuJudgeLlm, type JudgeLlmConfig } from '../eval/judge.ts';
import type { JudgeLlm } from '../types/verify.ts';

const VERIFICATION_SYSTEM_PROMPT = [
  'You are a clinical claim verifier. You receive a clinical claim and the FHIR',
  'resources that the assistant cited as evidence. Your job: determine whether',
  'the resources fairly support the claim.',
  '',
  'Be conservative — when in doubt, return verdict=false. The downstream effect of',
  'a false-positive (verdict=true on a weak claim) is that an unsupported clinical',
  'statement reaches a clinician. The downstream effect of a false-negative',
  '(verdict=false on a sound claim) is that a supported line is silently dropped',
  'and the assistant tries again.',
  '',
  'Output ONLY a JSON object: {"verdict": true|false, "reasoning": "<one sentence>"}.',
].join(' ');

export interface HaikuJudgeLlmConfig extends JudgeLlmConfig {}

/**
 * Production verification judge. Backed by Claude Haiku 4.5 by default.
 *
 * Construct one per process and reuse — the underlying SDK client maintains
 * a connection pool. Tests should pass `MockJudgeLlm` instead.
 */
export class HaikuJudgeLlm implements JudgeLlm {
  private readonly delegate: EvalHaikuJudgeLlm;

  constructor(config: HaikuJudgeLlmConfig = {}) {
    this.delegate = new EvalHaikuJudgeLlm({
      ...config,
      systemPrompt: config.systemPrompt ?? VERIFICATION_SYSTEM_PROMPT,
    });
  }

  judge(args: {
    prompt: string;
    resources?: unknown[];
    maxTokens?: number;
  }): Promise<{ verdict: boolean; reasoning?: string; tokensUsed: number }> {
    return this.delegate.judge(args);
  }

  judgeBatch(args: {
    items: ReadonlyArray<{ prompt: string; resources?: unknown[] }>;
    maxTokens?: number;
  }): Promise<{
    verdicts: ReadonlyArray<{ verdict: boolean; reasoning?: string }>;
    tokensUsed: number;
  }> {
    return this.delegate.judgeBatch(args);
  }
}
