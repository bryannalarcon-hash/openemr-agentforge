/**
 * S6 Verification Layer eval entry point. Loads all JSON cases under
 * `cases/`, runs each through the production `DefaultVerifier` wired to
 * S0's `MockFhirClient` + `MockKnowledgeAssets` + `MockJudgeLlm`, and
 * compares the result to the case's expected shape.
 *
 * @package   AgentForge
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCli } from '../../../src/eval/cli.ts';
import { customJudge } from '../../../src/eval/judge-fns.ts';
import { judgeSelector, type ExecuteFn } from '../../../src/eval/runner.ts';
import { MockFhirClient } from '../../../src/fixtures/mocks/mock-fhir-client.ts';
import { MockJudgeLlm } from '../../../src/fixtures/mocks/mock-judge-llm.ts';
import { MockKnowledgeAssets } from '../../../src/fixtures/mocks/mock-knowledge-assets.ts';
import { MockTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';
import type { FinalAnswer } from '../../../src/types/citations.ts';
import { patientId, userId } from '../../../src/types/ids.ts';
import type { ClaimClass, VerificationContext } from '../../../src/types/verify.ts';
import { buildVerifier } from '../../../src/verify/index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES_GLOB = resolve(HERE, 'cases/*.json');
const REPORTS_DIR = resolve(HERE, 'reports');

interface VerifyCaseInput {
  readonly answer: FinalAnswer;
  /** Per-citation Class-B verdicts in iteration order. */
  readonly judgeScript?: ReadonlyArray<{ verdict: boolean; reasoning?: string }>;
  /** Recommendation-detector LLM verdict. Ignored if skipRecommendationJudge=true. */
  readonly recommendationVerdict?: boolean;
  readonly recommendationReasoning?: string;
  readonly skipRecommendationJudge?: boolean;
}

interface VerifyCaseExpected {
  readonly pass: boolean;
  readonly failureCount: number;
  readonly failureReasons?: ReadonlyArray<string>;
  readonly classes?: ReadonlyArray<ClaimClass>;
}

interface VerifyCaseActual {
  readonly pass: boolean;
  readonly failureCount: number;
  readonly failureReasons: ReadonlyArray<string>;
  readonly classes: ReadonlyArray<ClaimClass>;
  readonly durationMs: number;
}

const tracer = new MockTracer();

function makeContext(judge: MockJudgeLlm): VerificationContext {
  return {
    patientId: patientId('patient-elena-rivera'),
    userId: userId('eval-user'),
    authToken: 'eval-user-token',
    fhir: new MockFhirClient(),
    knowledge: new MockKnowledgeAssets(),
    judgeLlm: judge,
  };
}

/**
 * The recommendation detector consumes one judge call (when not skipped),
 * and Class-B consumes one judge call per citation in the group. We script
 * the recommendation verdict first, then the Class-B verdicts in iteration
 * order, so a case author only has to know the per-citation verdicts.
 */
function scriptJudge(judge: MockJudgeLlm, input: VerifyCaseInput): void {
  if (input.skipRecommendationJudge !== true) {
    if (input.recommendationVerdict !== undefined) {
      judge.scriptNext(input.recommendationVerdict, input.recommendationReasoning);
    } else {
      // No regex match expected; the detector returns early, no judge call.
    }
  }
  for (const verdict of input.judgeScript ?? []) {
    judge.scriptNext(verdict.verdict, verdict.reasoning);
  }
}

const execute: ExecuteFn<VerifyCaseInput> = async (input) => {
  const judge = new MockJudgeLlm();
  scriptJudge(judge, input);
  const verifier = buildVerifier({
    skipRecommendationJudge: input.skipRecommendationJudge === true,
  });
  const result = await verifier.verify(input.answer, makeContext(judge));
  const actual: VerifyCaseActual = {
    pass: result.pass,
    failureCount: result.failures.length,
    failureReasons: result.failures.map((f) => f.reason ?? 'unknown'),
    classes: result.perClaim.map((p) => p.class),
    durationMs: result.durationMs,
  };
  return actual;
};

function arraysEqual<T>(a: ReadonlyArray<T>, b: ReadonlyArray<T>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const expectedShapeJudge = customJudge((rawActual, rawExpected) => {
  const actual = rawActual as VerifyCaseActual;
  const expected = rawExpected as VerifyCaseExpected;
  if (actual.pass !== expected.pass) return false;
  if (actual.failureCount !== expected.failureCount) return false;
  if (expected.failureReasons !== undefined) {
    if (!arraysEqual(actual.failureReasons, expected.failureReasons)) return false;
  }
  if (expected.classes !== undefined) {
    if (!arraysEqual(actual.classes, expected.classes)) return false;
  }
  return true;
});

const judge = judgeSelector<VerifyCaseInput, VerifyCaseExpected>(() => expectedShapeJudge);

async function main(): Promise<void> {
  const exitCode = await runCli(
    {
      name: 'verify',
      cases: CASES_GLOB,
      execute,
      judge,
      reportsDir: REPORTS_DIR,
      tracer,
    },
    { argv: process.argv.slice(2) },
  );
  process.stdout.write(`Tracer recorded ${tracer.spans.length} spans\n`);
  process.exit(exitCode);
}

main().catch((err) => {
  process.stderr.write(
    `verify eval crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
