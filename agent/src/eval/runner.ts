/**
 * EvalRunner — runs cases through an `execute` function, hands the result
 * to a JudgeFn, times each case, accumulates token+cost+budget data, and
 * returns an EvalReport. Cancellation is via AbortSignal.
 *
 * @package   AgentForge
 */

import type { Tracer } from '../types/observability.ts';

import type { EvalCase } from './case.ts';
import { computeCostUsd, DEFAULT_JUDGE_MODEL } from './cost.ts';
import type { JudgeFn, JudgeOutcome } from './judge-fns.ts';
import { attachCaseToTrace } from './tracing.ts';

export interface CaseResult {
  readonly id: string;
  readonly description: string;
  readonly judgeKind: string;
  readonly pass: boolean;
  readonly reasoning?: string;
  readonly durationMs: number;
  readonly tokensUsed: number;
  readonly costUsd: number;
  readonly budgetExceeded?: ReadonlyArray<'latency' | 'cost'>;
  readonly error?: string;
}

export interface EvalReport {
  readonly suite: string;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly perCase: ReadonlyArray<CaseResult>;
  readonly totalDurationMs: number;
  readonly totalCostUsd: number;
  readonly totalTokensUsed: number;
  readonly startedAt: string;
  readonly finishedAt: string;
}

export interface ExecuteResult {
  readonly output: unknown;
  readonly tokensUsed?: number;
  readonly model?: string;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export type ExecuteFn<I = unknown> = (input: I, signal: AbortSignal) => Promise<unknown | ExecuteResult>;

export interface RunnerOptions {
  readonly suite?: string;
  readonly signal?: AbortSignal;
  readonly tracer?: Tracer;
  readonly costModel?: string;
}

/**
 * Per-case judge selector. Unlike a bare arrow function, this carries a
 * brand so `run()` can unambiguously distinguish a `JudgeFn` (verdict
 * function) from a per-case selector (returns a `JudgeFn`).
 */
export interface JudgeSelector<I = unknown, E = unknown> {
  readonly __isJudgeSelector: true;
  select(kase: EvalCase<I, E>): JudgeFn;
}

export function judgeSelector<I = unknown, E = unknown>(
  fn: (kase: EvalCase<I, E>) => JudgeFn,
): JudgeSelector<I, E> {
  return { __isJudgeSelector: true, select: fn };
}

function isJudgeSelector(value: unknown): value is JudgeSelector {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { __isJudgeSelector?: unknown }).__isJudgeSelector === true
  );
}

export class CancelledError extends Error {
  public override readonly name = 'CancelledError';
  public readonly code = 'CANCELLED';
  constructor(message: string = 'Eval run cancelled') {
    super(message);
  }
}

function isExecuteResult(value: unknown): value is ExecuteResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    'output' in (value as Record<string, unknown>) &&
    Object.keys(value as Record<string, unknown>).every((k) =>
      ['output', 'tokensUsed', 'model', 'cacheReadTokens', 'cacheWriteTokens'].includes(k),
    )
  );
}

export interface EvalRunner {
  run<I, E>(
    cases: ReadonlyArray<EvalCase<I, E>>,
    execute: ExecuteFn<I>,
    judge: JudgeFn | JudgeSelector<I, E>,
    options?: RunnerOptions,
  ): Promise<EvalReport>;
}

export class DefaultEvalRunner implements EvalRunner {
  async run<I, E>(
    cases: ReadonlyArray<EvalCase<I, E>>,
    execute: ExecuteFn<I>,
    judge: JudgeFn | JudgeSelector<I, E>,
    options: RunnerOptions = {},
  ): Promise<EvalReport> {
    const suite = options.suite ?? 'unnamed';
    const signal = options.signal ?? new AbortController().signal;
    const startedAt = new Date().toISOString();
    const startedMs = Date.now();
    const perCase: CaseResult[] = [];

    for (const c of cases) {
      if (signal.aborted) {
        perCase.push({
          id: c.id,
          description: c.description,
          judgeKind: c.judge,
          pass: false,
          durationMs: 0,
          tokensUsed: 0,
          costUsd: 0,
          error: 'cancelled before run',
        });
        continue;
      }
      const caseStarted = Date.now();
      let output: unknown;
      let tokensUsed = 0;
      let costUsd = 0;
      let outcome: JudgeOutcome = { pass: false };
      let errorMessage: string | undefined;

      try {
        const raw = await execute(c.input, signal);
        if (isExecuteResult(raw)) {
          output = raw.output;
          tokensUsed += raw.tokensUsed ?? 0;
          if ((raw.tokensUsed ?? 0) > 0) {
            const costArgs: Parameters<typeof computeCostUsd>[0] = {
              model: raw.model ?? options.costModel ?? DEFAULT_JUDGE_MODEL,
              inputTokens: raw.tokensUsed ?? 0,
              outputTokens: 0,
            };
            if (raw.cacheReadTokens !== undefined) {
              Object.assign(costArgs, { cacheReadTokens: raw.cacheReadTokens });
            }
            if (raw.cacheWriteTokens !== undefined) {
              Object.assign(costArgs, { cacheWriteTokens: raw.cacheWriteTokens });
            }
            costUsd += computeCostUsd(costArgs);
          }
        } else {
          output = raw;
        }
        const judgeFn: JudgeFn = isJudgeSelector(judge)
          ? (judge as JudgeSelector<I, E>).select(c)
          : (judge as JudgeFn);
        outcome = await judgeFn(output, c.expected);
        if (outcome.tokensUsed && outcome.tokensUsed > 0) {
          tokensUsed += outcome.tokensUsed;
          costUsd += computeCostUsd({
            model: options.costModel ?? DEFAULT_JUDGE_MODEL,
            inputTokens: outcome.tokensUsed,
            outputTokens: 0,
          });
        }
      } catch (err) {
        errorMessage = err instanceof Error ? err.message : String(err);
      }

      const durationMs = Date.now() - caseStarted;
      const budgetExceeded: Array<'latency' | 'cost'> = [];
      if (c.budget?.maxLatencyMs !== undefined && durationMs > c.budget.maxLatencyMs) {
        budgetExceeded.push('latency');
      }
      if (c.budget?.maxCostUsd !== undefined && costUsd > c.budget.maxCostUsd) {
        budgetExceeded.push('cost');
      }

      const pass = errorMessage === undefined && outcome.pass && budgetExceeded.length === 0;
      const result: CaseResult = {
        id: c.id,
        description: c.description,
        judgeKind: c.judge,
        pass,
        durationMs,
        tokensUsed,
        costUsd,
        ...(outcome.reasoning !== undefined ? { reasoning: outcome.reasoning } : {}),
        ...(budgetExceeded.length > 0 ? { budgetExceeded } : {}),
        ...(errorMessage !== undefined ? { error: errorMessage } : {}),
      };
      perCase.push(result);

      if (options.tracer) {
        attachCaseToTrace(options.tracer, suite, result);
      }
    }

    const finishedAt = new Date().toISOString();
    const totalDurationMs = Date.now() - startedMs;
    const passed = perCase.filter((r) => r.pass).length;
    const failed = perCase.length - passed;
    const totalCostUsd = perCase.reduce((sum, r) => sum + r.costUsd, 0);
    const totalTokensUsed = perCase.reduce((sum, r) => sum + r.tokensUsed, 0);

    return {
      suite,
      total: perCase.length,
      passed,
      failed,
      perCase,
      totalDurationMs,
      totalCostUsd,
      totalTokensUsed,
      startedAt,
      finishedAt,
    };
  }
}
