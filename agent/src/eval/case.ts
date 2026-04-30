/**
 * EvalCase shape and JSON loader. Cases live as standalone JSON files so
 * each subsystem can author them without touching TS source. We hand-roll
 * validation (no zod) to keep the harness dependency surface to just the
 * Anthropic SDK.
 *
 * @package   AgentForge
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

export type JudgeKind = 'string-equal' | 'shape-match' | 'llm' | 'custom';

export interface EvalBudget {
  readonly maxLatencyMs?: number;
  readonly maxCostUsd?: number;
}

export interface EvalCase<Input = unknown, Expected = unknown> {
  readonly id: string;
  readonly description: string;
  readonly input: Input;
  readonly expected: Expected;
  readonly judge: JudgeKind;
  readonly budget?: EvalBudget;
}

export class EvalCaseValidationError extends Error {
  public override readonly name = 'EvalCaseValidationError';
  public readonly code = 'EVAL_CASE_INVALID';
  public readonly file: string;
  public readonly reason: string;

  constructor(file: string, reason: string) {
    super(`Invalid eval case in ${file}: ${reason}`);
    this.file = file;
    this.reason = reason;
  }
}

const JUDGE_KINDS: ReadonlySet<JudgeKind> = new Set([
  'string-equal',
  'shape-match',
  'llm',
  'custom',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validateEvalCase(value: unknown, file: string): EvalCase {
  if (!isRecord(value)) {
    throw new EvalCaseValidationError(file, 'top-level value must be an object');
  }
  const { id, description, judge, budget } = value;
  if (typeof id !== 'string' || id.length === 0) {
    throw new EvalCaseValidationError(file, 'field "id" must be a non-empty string');
  }
  if (typeof description !== 'string') {
    throw new EvalCaseValidationError(file, 'field "description" must be a string');
  }
  if (!('input' in value)) {
    throw new EvalCaseValidationError(file, 'field "input" is required');
  }
  if (!('expected' in value)) {
    throw new EvalCaseValidationError(file, 'field "expected" is required');
  }
  if (typeof judge !== 'string' || !JUDGE_KINDS.has(judge as JudgeKind)) {
    throw new EvalCaseValidationError(
      file,
      `field "judge" must be one of ${[...JUDGE_KINDS].join(', ')}`,
    );
  }
  if (budget !== undefined) {
    if (!isRecord(budget)) {
      throw new EvalCaseValidationError(file, 'field "budget" must be an object');
    }
    if (budget.maxLatencyMs !== undefined && typeof budget.maxLatencyMs !== 'number') {
      throw new EvalCaseValidationError(file, 'budget.maxLatencyMs must be a number');
    }
    if (budget.maxCostUsd !== undefined && typeof budget.maxCostUsd !== 'number') {
      throw new EvalCaseValidationError(file, 'budget.maxCostUsd must be a number');
    }
  }
  const out: EvalCase = {
    id,
    description,
    input: value.input,
    expected: value.expected,
    judge: judge as JudgeKind,
  };
  if (budget !== undefined) {
    return { ...out, budget: budget as EvalBudget };
  }
  return out;
}

export function parseEvalCaseFile(file: string): EvalCase {
  const raw = readFileSync(file, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new EvalCaseValidationError(
      file,
      `JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return validateEvalCase(parsed, file);
}

/**
 * Tiny glob: supports a single trailing `**\/*.json` (or `*.json`) suffix.
 * The eval harness only needs "all JSON files under dir X" — we don't ship
 * a full glob engine for that. Anything else throws.
 */
function expandGlob(pattern: string): string[] {
  const recursiveSuffix = '/**/*.json';
  const flatSuffix = '/*.json';
  let dir: string;
  let recursive: boolean;
  if (pattern.endsWith(recursiveSuffix)) {
    dir = pattern.slice(0, -recursiveSuffix.length);
    recursive = true;
  } else if (pattern.endsWith(flatSuffix)) {
    dir = pattern.slice(0, -flatSuffix.length);
    recursive = false;
  } else if (pattern.endsWith('.json')) {
    return [pattern];
  } else {
    throw new Error(
      `Unsupported glob pattern "${pattern}" — use a directory plus *.json or **\/*.json`,
    );
  }
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(d, name);
      const stat = statSync(full);
      if (stat.isDirectory()) {
        if (recursive) walk(full);
      } else if (stat.isFile() && name.endsWith('.json')) {
        out.push(full);
      }
    }
  };
  walk(dir);
  return out;
}

export async function loadCases(globPattern: string, cwd: string = process.cwd()): Promise<EvalCase[]> {
  const pattern = isAbsolute(globPattern) ? globPattern : resolve(cwd, globPattern);
  const files = expandGlob(pattern);
  files.sort();
  return files.map((f) => parseEvalCaseFile(f));
}
