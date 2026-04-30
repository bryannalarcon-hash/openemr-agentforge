/**
 * eval:knowledge entry point for the S2 Knowledge Assets subsystem.
 *
 * Dispatch is by `input.fn`:
 *   - "resolveLoinc"         → KnowledgeAssets.resolveLoinc(input.arg)
 *   - "monitoringLabsForDrug"→ KnowledgeAssets.monitoringLabsForDrug(input.arg)
 *   - "maxDoseFor"           → KnowledgeAssets.maxDoseFor(input.arg)
 *
 * Judges used:
 *   - "shape-match" — for structured results and null
 *   - "custom"      — for "has-loinc-<code>" expected strings (monitoring
 *                     cases assert a specific LOINC appears in the array)
 *
 * Exit code 0 if all cases pass; 1 if any fail.
 *
 * @package   AgentForge
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCli, relativeToScript } from '../../../src/eval/cli.ts';
import {
  customJudge,
  shapeMatchJudge,
  type JudgeFn,
} from '../../../src/eval/judge-fns.ts';
import { judgeSelector, type ExecuteFn, type ExecuteResult } from '../../../src/eval/runner.ts';
import type { EvalCase } from '../../../src/eval/case.ts';
import { defaultKnowledgeAssets } from '../../../src/clinical/index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES_GLOB = resolve(HERE, 'cases/**/*.json');
const REPORTS_DIR = resolve(HERE, 'reports');

const ka = defaultKnowledgeAssets();

// ── Execute function ──────────────────────────────────────────────────────────

interface KnowledgeInput {
  fn: 'resolveLoinc' | 'monitoringLabsForDrug' | 'maxDoseFor';
  arg: string;
}

function isKnowledgeInput(value: unknown): value is KnowledgeInput {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['fn'] === 'string' &&
    (v['fn'] === 'resolveLoinc' || v['fn'] === 'monitoringLabsForDrug' || v['fn'] === 'maxDoseFor') &&
    typeof v['arg'] === 'string'
  );
}

const execute: ExecuteFn<unknown> = async (input): Promise<unknown | ExecuteResult> => {
  if (!isKnowledgeInput(input)) {
    throw new Error(`Invalid input shape: ${JSON.stringify(input)}`);
  }
  switch (input.fn) {
    case 'resolveLoinc':
      return ka.resolveLoinc(input.arg);
    case 'monitoringLabsForDrug':
      return ka.monitoringLabsForDrug(input.arg);
    case 'maxDoseFor':
      return ka.maxDoseFor(input.arg);
  }
};

// ── Custom judge for "has-loinc-<code>" monitoring assertions ─────────────────

/**
 * When `expected` is a string matching "has-loinc-<code>", the actual value
 * must be an array of MonitoringLabSpec containing at least one entry with
 * that loincCode.
 */
const hasLoincJudge: JudgeFn = customJudge((actual, expected) => {
  if (typeof expected !== 'string' || !expected.startsWith('has-loinc-')) {
    return false;
  }
  const code = expected.slice('has-loinc-'.length);
  if (!Array.isArray(actual)) return false;
  return actual.some(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      (entry as Record<string, unknown>)['loincCode'] === code,
  );
});

// ── Judge selector ────────────────────────────────────────────────────────────

const judgesByKind: Record<string, JudgeFn> = {
  'shape-match': shapeMatchJudge(),
  custom: hasLoincJudge,
};

const judge = judgeSelector((kase: EvalCase<unknown, unknown>) => {
  const fn = judgesByKind[kase.judge];
  if (fn === undefined) {
    throw new Error(`No judge registered for kind "${kase.judge}"`);
  }
  return fn;
});

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const exitCode = await runCli(
    {
      name: 'knowledge',
      cases: CASES_GLOB,
      execute,
      judge,
      reportsDir: REPORTS_DIR,
    },
    { argv: process.argv.slice(2) },
  );

  process.exit(exitCode);
}

main().catch((err: unknown) => {
  process.stderr.write(
    `eval:knowledge crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
