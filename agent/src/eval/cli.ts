/**
 * Eval CLI. A subsystem registers its eval(s) by calling `runCli({...})`
 * from a thin entry-point module wired into package.json. The CLI:
 *   - parses --name=<suite>, --reports-dir=<path>, --cases=<glob>
 *   - loads cases, runs them through the registered execute+judge,
 *   - writes JSON / Markdown / JUnit reports,
 *   - prints a console summary,
 *   - exits with the failure count, capped at 1 (CI green/red).
 *
 * @package   AgentForge
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import type { Tracer } from '../types/observability.ts';

import { type EvalCase, loadCases } from './case.ts';
import type { JudgeFn } from './judge-fns.ts';
import {
  reportToConsole,
  reportToJson,
  reportToJUnit,
  reportToMarkdown,
} from './reporter.ts';
import { DefaultEvalRunner, type EvalRunner, type ExecuteFn, type RunnerOptions } from './runner.ts';

export interface CliRegistration<I = unknown, E = unknown> {
  readonly name: string;
  readonly cases: ReadonlyArray<EvalCase<I, E>> | string;
  readonly execute: ExecuteFn<I>;
  readonly judge: JudgeFn;
  readonly reportsDir?: string;
  readonly tracer?: Tracer;
  readonly costModel?: string;
  readonly runner?: EvalRunner;
}

export interface CliOptions {
  readonly argv?: ReadonlyArray<string>;
  readonly cwd?: string;
  readonly stdout?: NodeJS.WriteStream;
}

interface ParsedArgs {
  readonly name?: string;
  readonly cases?: string;
  readonly reportsDir?: string;
  readonly noColor: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): ParsedArgs {
  let name: string | undefined;
  let cases: string | undefined;
  let reportsDir: string | undefined;
  let noColor = false;
  for (const arg of argv) {
    if (arg.startsWith('--name=')) name = arg.slice('--name='.length);
    else if (arg.startsWith('--cases=')) cases = arg.slice('--cases='.length);
    else if (arg.startsWith('--reports-dir=')) reportsDir = arg.slice('--reports-dir='.length);
    else if (arg === '--no-color') noColor = true;
  }
  return {
    ...(name ? { name } : {}),
    ...(cases ? { cases } : {}),
    ...(reportsDir ? { reportsDir } : {}),
    noColor,
  };
}

export async function runCli<I, E>(
  registration: CliRegistration<I, E>,
  options: CliOptions = {},
): Promise<number> {
  const argv = options.argv ?? process.argv.slice(2);
  const cwd = options.cwd ?? process.cwd();
  const stdout = options.stdout ?? process.stdout;
  const parsed = parseArgs(argv);

  const suite = parsed.name ?? registration.name;
  const reportsDir = resolve(
    cwd,
    parsed.reportsDir ?? registration.reportsDir ?? `tests/eval/${suite}/reports`,
  );

  const casesSpec = parsed.cases ?? (typeof registration.cases === 'string' ? registration.cases : null);
  const cases: ReadonlyArray<EvalCase<I, E>> =
    casesSpec !== null
      ? ((await loadCases(casesSpec, cwd)) as ReadonlyArray<EvalCase<I, E>>)
      : (registration.cases as ReadonlyArray<EvalCase<I, E>>);

  const runner = registration.runner ?? new DefaultEvalRunner();
  const runOptions: RunnerOptions = {
    suite,
    ...(registration.tracer ? { tracer: registration.tracer } : {}),
    ...(registration.costModel ? { costModel: registration.costModel } : {}),
  };

  const report = await runner.run(cases, registration.execute, registration.judge, runOptions);

  mkdirSync(reportsDir, { recursive: true });
  writeFileSync(join(reportsDir, 'report.json'), reportToJson(report));
  writeFileSync(join(reportsDir, 'report.md'), reportToMarkdown(report));
  writeFileSync(join(reportsDir, 'junit.xml'), reportToJUnit(report));

  stdout.write(`${reportToConsole(report, !parsed.noColor)}\n`);
  stdout.write(`Reports written to ${reportsDir}\n`);

  return Math.min(report.failed, 1);
}

/**
 * Resolve a path relative to the calling module's URL — saves a few lines
 * of boilerplate in subsystem entry points.
 */
export function relativeToScript(scriptUrl: string, ...segments: string[]): string {
  const here = dirname(new URL(scriptUrl).pathname);
  return resolve(here, ...segments);
}
