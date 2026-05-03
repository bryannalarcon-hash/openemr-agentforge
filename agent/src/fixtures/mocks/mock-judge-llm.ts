/**
 * MockJudgeLlm — configurable verdicts; defaults to verdict: true. Records
 * every prompt for assertion. Used by S6 (Verifier) and S1 (Eval Harness)
 * during parallel build.
 *
 * @package   AgentForge
 */

import type { JudgeLlm } from '../../types/verify.ts';

export interface MockJudgeRecord {
  prompt: string;
  resources?: unknown[];
  maxTokens?: number;
}

export class MockJudgeLlm implements JudgeLlm {
  public defaultVerdict = true;
  public defaultReasoning: string | undefined = undefined;
  public tokensPerCall = 50;
  public readonly records: MockJudgeRecord[] = [];
  private readonly scripted: Array<{ verdict: boolean; reasoning?: string }> = [];

  scriptNext(verdict: boolean, reasoning?: string): void {
    this.scripted.push(reasoning === undefined ? { verdict } : { verdict, reasoning });
  }

  async judge(args: {
    prompt: string;
    resources?: unknown[];
    maxTokens?: number;
  }): Promise<{ verdict: boolean; reasoning?: string; tokensUsed: number }> {
    const record: MockJudgeRecord = { prompt: args.prompt };
    if (args.resources !== undefined) record.resources = args.resources;
    if (args.maxTokens !== undefined) record.maxTokens = args.maxTokens;
    this.records.push(record);
    const next = this.scripted.shift();
    if (next) {
      return { ...next, tokensUsed: this.tokensPerCall };
    }
    const result: { verdict: boolean; reasoning?: string; tokensUsed: number } = {
      verdict: this.defaultVerdict,
      tokensUsed: this.tokensPerCall,
    };
    if (this.defaultReasoning !== undefined) result.reasoning = this.defaultReasoning;
    return result;
  }

  /**
   * Batched mock — returns one verdict per item. Pulls scripted verdicts
   * one-at-a-time for each item; uncovered items use defaultVerdict.
   * Records the batch as a SINGLE entry (with `resources` containing the
   * combined resources) so test assertions on call count match production
   * "1 batch call replaces N individual calls" semantics.
   */
  async judgeBatch(args: {
    items: ReadonlyArray<{ prompt: string; resources?: unknown[] }>;
    maxTokens?: number;
  }): Promise<{
    verdicts: ReadonlyArray<{ verdict: boolean; reasoning?: string }>;
    tokensUsed: number;
  }> {
    const combinedPrompt = args.items.map((it, i) => `[${i + 1}] ${it.prompt}`).join('\n\n');
    const combinedResources = args.items.flatMap((it) => it.resources ?? []);
    const record: MockJudgeRecord = { prompt: combinedPrompt };
    if (combinedResources.length > 0) record.resources = combinedResources;
    if (args.maxTokens !== undefined) record.maxTokens = args.maxTokens;
    this.records.push(record);

    const verdicts: Array<{ verdict: boolean; reasoning?: string }> = [];
    for (let i = 0; i < args.items.length; i += 1) {
      const next = this.scripted.shift();
      if (next) {
        verdicts.push(next);
      } else {
        const v: { verdict: boolean; reasoning?: string } = { verdict: this.defaultVerdict };
        if (this.defaultReasoning !== undefined) v.reasoning = this.defaultReasoning;
        verdicts.push(v);
      }
    }
    return { verdicts, tokensUsed: this.tokensPerCall };
  }

  reset(): void {
    this.records.length = 0;
    this.scripted.length = 0;
    this.defaultVerdict = true;
    this.defaultReasoning = undefined;
  }
}
