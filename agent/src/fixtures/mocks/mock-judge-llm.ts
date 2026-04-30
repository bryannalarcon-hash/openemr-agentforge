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

  reset(): void {
    this.records.length = 0;
    this.scripted.length = 0;
    this.defaultVerdict = true;
    this.defaultReasoning = undefined;
  }
}
