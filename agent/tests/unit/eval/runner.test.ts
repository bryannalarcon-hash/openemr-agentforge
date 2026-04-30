/**
 * Self-test 4+5+6+8: latency-budget enforcement, cost-budget enforcement,
 * cancellation, score-attach-to-trace.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { MockTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';
import type { EvalCase } from '../../../src/eval/case.ts';
import { stringEqualJudge } from '../../../src/eval/judge-fns.ts';
import {
  DefaultEvalRunner,
  type ExecuteFn,
} from '../../../src/eval/runner.ts';

test('runner enforces latency budget', async () => {
  const runner = new DefaultEvalRunner();
  const cases: EvalCase<string, string>[] = [
    {
      id: 'slow-case',
      description: 'sleeps past budget',
      input: 'in',
      expected: 'out',
      judge: 'string-equal',
      budget: { maxLatencyMs: 5 },
    },
  ];
  const execute: ExecuteFn<string> = async () => {
    await new Promise((r) => setTimeout(r, 50));
    return 'out';
  };
  const report = await runner.run(cases, execute, stringEqualJudge());
  assert.equal(report.passed, 0);
  assert.equal(report.failed, 1);
  const first = report.perCase[0];
  assert.ok(first);
  assert.deepEqual(first.budgetExceeded, ['latency']);
});

test('runner enforces cost budget', async () => {
  const runner = new DefaultEvalRunner();
  const cases: EvalCase<string, string>[] = [
    {
      id: 'expensive-case',
      description: 'over cost budget',
      input: 'in',
      expected: 'out',
      judge: 'string-equal',
      budget: { maxCostUsd: 0.0000001 },
    },
  ];
  const execute: ExecuteFn<string> = async () => ({
    output: 'out',
    tokensUsed: 1_000_000, // a million tokens => $1 input cost on Haiku
    model: 'claude-haiku-4-5-20251001',
  });
  const report = await runner.run(cases, execute, stringEqualJudge());
  const first = report.perCase[0];
  assert.ok(first);
  assert.equal(first.pass, false);
  assert.deepEqual(first.budgetExceeded, ['cost']);
  assert.ok(first.costUsd > 0);
});

test('runner respects AbortSignal cancellation', async () => {
  const runner = new DefaultEvalRunner();
  const cases: EvalCase<string, string>[] = [
    { id: 'a', description: '', input: 'x', expected: 'x', judge: 'string-equal' },
    { id: 'b', description: '', input: 'x', expected: 'x', judge: 'string-equal' },
  ];
  const ctrl = new AbortController();
  ctrl.abort();
  const execute: ExecuteFn<string> = async (input) => input;
  const report = await runner.run(cases, execute, stringEqualJudge(), { signal: ctrl.signal });
  assert.equal(report.passed, 0);
  assert.equal(report.failed, 2);
  for (const r of report.perCase) {
    assert.equal(r.error, 'cancelled before run');
  }
});

test('runner attaches each case to a tracer span', async () => {
  const tracer = new MockTracer();
  const runner = new DefaultEvalRunner();
  const cases: EvalCase<string, string>[] = [
    { id: 'pass-case', description: '', input: 'x', expected: 'x', judge: 'string-equal' },
    { id: 'fail-case', description: '', input: 'x', expected: 'y', judge: 'string-equal' },
  ];
  const execute: ExecuteFn<string> = async (input) => input;
  await runner.run(cases, execute, stringEqualJudge(), { tracer, suite: 'demo' });
  assert.equal(tracer.spans.length, 2);
  const passSpan = tracer.spans.find((s) => s.attributes['eval.case_id'] === 'pass-case');
  const failSpan = tracer.spans.find((s) => s.attributes['eval.case_id'] === 'fail-case');
  assert.ok(passSpan);
  assert.ok(failSpan);
  assert.equal(passSpan.attributes['eval.pass'], true);
  assert.equal(passSpan.status, 'ok');
  assert.equal(failSpan.attributes['eval.pass'], false);
  assert.equal(failSpan.status, 'error');
  assert.equal(passSpan.ended, true);
  assert.equal(failSpan.ended, true);
});
