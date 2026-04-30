/**
 * Demo eval runner. Wires the harness with stub execute + per-case judge
 * dispatch so `npm run eval:demo` exits green using only mocks. Doubles
 * as the harness's own end-to-end self-test.
 *
 * @package   AgentForge
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCli } from '../../../src/eval/cli.ts';
import {
  customJudge,
  llmJudge,
  shapeMatchJudge,
  stringEqualJudge,
  type JudgeFn,
} from '../../../src/eval/judge-fns.ts';
import { judgeSelector, type ExecuteFn, type ExecuteResult } from '../../../src/eval/runner.ts';
import { MockJudgeLlm } from '../../../src/fixtures/mocks/mock-judge-llm.ts';
import { MockTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES_GLOB = resolve(HERE, 'cases/**/*.json');
const REPORTS_DIR = resolve(HERE, 'reports');

const judgeLlm = new MockJudgeLlm();
const tracer = new MockTracer();

const customJudgeFn = customJudge(
  (actual, expected) =>
    typeof actual === 'string' && typeof expected === 'number' && actual.length === expected,
);

const llmJudgeFn = llmJudge(judgeLlm, (actual) => ({
  prompt: `Is the following output reasonable? ${JSON.stringify(actual)}`,
}));

const judgesByKind: Record<string, JudgeFn> = {
  'string-equal': stringEqualJudge(),
  'shape-match': shapeMatchJudge(),
  llm: llmJudgeFn,
  custom: customJudgeFn,
};

const judge = judgeSelector((kase) => {
  const fn = judgesByKind[kase.judge];
  if (!fn) throw new Error(`No judge registered for kind "${kase.judge}"`);
  return fn;
});

const execute: ExecuteFn<unknown> = async (input): Promise<unknown | ExecuteResult> => {
  if (typeof input === 'string') {
    if (input.startsWith('tokens=')) {
      const n = Number.parseInt(input.slice('tokens='.length), 10);
      return { output: 'ok', tokensUsed: n, model: 'claude-haiku-4-5-20251001' };
    }
    return input;
  }
  if (typeof input === 'object' && input !== null && 'patient' in (input as Record<string, unknown>)) {
    return { name: 'Elena Rivera', age: 58, active: true, _trace: 'extra-field' };
  }
  return input;
};

async function main(): Promise<void> {
  const exitCode = await runCli(
    {
      name: 'demo',
      cases: CASES_GLOB,
      execute,
      judge,
      reportsDir: REPORTS_DIR,
      tracer,
    },
    { argv: process.argv.slice(2) },
  );

  process.stdout.write(
    `Tracer recorded ${tracer.spans.length} spans; MockJudgeLlm recorded ${judgeLlm.records.length} prompts\n`,
  );

  process.exit(exitCode);
}

main().catch((err) => {
  process.stderr.write(
    `Demo eval crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
