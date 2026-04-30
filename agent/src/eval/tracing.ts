/**
 * Tracer integration. When a Tracer (S7 contract) is passed to the runner,
 * each case becomes a span with pass/fail + budget attributes. Falls back
 * to NoOpTracer when none supplied.
 *
 * @package   AgentForge
 */

import type { Tracer } from '../types/observability.ts';

import type { CaseResult } from './runner.ts';

export function attachCaseToTrace(tracer: Tracer, suite: string, result: CaseResult): void {
  const span = tracer.startSpan('eval.case', {
    'eval.suite': suite,
    'eval.case_id': result.id,
    'eval.judge_kind': result.judgeKind,
    'eval.pass': result.pass,
    'eval.duration_ms': result.durationMs,
    'eval.tokens_used': result.tokensUsed,
    'eval.cost_usd': result.costUsd,
  });
  if (result.budgetExceeded && result.budgetExceeded.length > 0) {
    span.setAttribute('eval.budget_exceeded', result.budgetExceeded.join(','));
  }
  if (result.reasoning !== undefined) {
    span.setAttribute('eval.reasoning', result.reasoning);
  }
  if (result.error !== undefined) {
    span.setAttribute('eval.error', result.error);
    span.setStatus('error', result.error);
  } else {
    span.setStatus(result.pass ? 'ok' : 'error', result.pass ? undefined : result.reasoning);
  }
  span.end();
}
