/**
 * Judge functions. A JudgeFn returns a verdict for an (actual, expected)
 * pair plus optional reasoning + token accounting (used by the LLM judge).
 *
 * @package   AgentForge
 */

import type { JudgeLlm } from '../types/verify.ts';

export interface JudgeOutcome {
  readonly pass: boolean;
  readonly reasoning?: string;
  readonly tokensUsed?: number;
}

export type JudgeFn = (actual: unknown, expected: unknown) => Promise<JudgeOutcome>;

function normalizeString(s: string): string {
  return s.trim().replace(/\s+/g, ' ');
}

export function stringEqualJudge(): JudgeFn {
  return async (actual, expected) => {
    if (typeof actual !== 'string' || typeof expected !== 'string') {
      return {
        pass: false,
        reasoning: `string-equal requires both sides to be strings (got ${typeof actual} vs ${typeof expected})`,
      };
    }
    const a = normalizeString(actual);
    const e = normalizeString(expected);
    if (a === e) return { pass: true };
    return { pass: false, reasoning: `expected "${e}", got "${a}"` };
  };
}

function shapeMatch(actual: unknown, expected: unknown, path: string): string | null {
  if (expected === null) {
    return actual === null ? null : `${path}: expected null, got ${typeof actual}`;
  }
  if (typeof expected !== 'object') {
    return Object.is(actual, expected)
      ? null
      : `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      return `${path}: expected array, got ${typeof actual}`;
    }
    if (actual.length !== expected.length) {
      return `${path}: expected length ${expected.length}, got ${actual.length}`;
    }
    for (let i = 0; i < expected.length; i++) {
      const err = shapeMatch(actual[i], expected[i], `${path}[${i}]`);
      if (err !== null) return err;
    }
    return null;
  }
  if (typeof actual !== 'object' || actual === null || Array.isArray(actual)) {
    return `${path}: expected object, got ${actual === null ? 'null' : Array.isArray(actual) ? 'array' : typeof actual}`;
  }
  const expRec = expected as Record<string, unknown>;
  const actRec = actual as Record<string, unknown>;
  for (const k of Object.keys(expRec)) {
    if (!(k in actRec)) return `${path}.${k}: missing`;
    const err = shapeMatch(actRec[k], expRec[k], `${path}.${k}`);
    if (err !== null) return err;
  }
  return null;
}

export function shapeMatchJudge(): JudgeFn {
  return async (actual, expected) => {
    const err = shapeMatch(actual, expected, '$');
    if (err === null) return { pass: true };
    return { pass: false, reasoning: err };
  };
}

export function customJudge(
  fn: (actual: unknown, expected: unknown) => boolean | Promise<boolean>,
): JudgeFn {
  return async (actual, expected) => {
    const result = await fn(actual, expected);
    return result ? { pass: true } : { pass: false, reasoning: 'custom judge returned false' };
  };
}

export type LlmJudgePromptBuilder = (actual: unknown, expected: unknown) => {
  prompt: string;
  resources?: unknown[];
  maxTokens?: number;
};

export function llmJudge(judge: JudgeLlm, promptBuilder: LlmJudgePromptBuilder): JudgeFn {
  return async (actual, expected) => {
    const built = promptBuilder(actual, expected);
    const args: { prompt: string; resources?: unknown[]; maxTokens?: number } = {
      prompt: built.prompt,
    };
    if (built.resources !== undefined) args.resources = built.resources;
    if (built.maxTokens !== undefined) args.maxTokens = built.maxTokens;
    const result = await judge.judge(args);
    const outcome: JudgeOutcome = { pass: result.verdict, tokensUsed: result.tokensUsed };
    if (result.reasoning !== undefined) {
      return { ...outcome, reasoning: result.reasoning };
    }
    return outcome;
  };
}

export function judgeForKind(
  kind: 'string-equal' | 'shape-match',
): JudgeFn;
export function judgeForKind(kind: string): JudgeFn | null {
  if (kind === 'string-equal') return stringEqualJudge();
  if (kind === 'shape-match') return shapeMatchJudge();
  return null;
}
