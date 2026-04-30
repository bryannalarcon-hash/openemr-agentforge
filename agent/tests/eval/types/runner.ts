/**
 * S0 eval runner — `npm run eval:types` entry point.
 *
 * Drives the type-level + fixture-loadability tests as a single eval
 * suite and emits a green/red report. The "type-level" assertions are
 * really compile-time, so the runner first invokes `tsc --noEmit` over
 * the whole package; a non-zero exit there fails the eval before any
 * runtime checks fire.
 *
 * Exit code:
 *   0  — typecheck and all tests passed.
 *   1  — typecheck or any test failed.
 *
 * @package   AgentForge
 */

import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

interface StepResult {
  name: string;
  pass: boolean;
  durationMs: number;
  detail?: string;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const AGENT_DIR = resolve(HERE, '..', '..', '..');

function runStep(name: string, command: string, args: string[]): StepResult {
  const started = Date.now();
  const result = spawnSync(command, args, {
    cwd: AGENT_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  const durationMs = Date.now() - started;
  const pass = result.status === 0;
  if (!pass) {
    const stderr = result.stderr?.trim() ?? '';
    const stdout = result.stdout?.trim() ?? '';
    return { name, pass, durationMs, detail: stderr || stdout || `exit=${result.status}` };
  }
  return { name, pass, durationMs };
}

function summarize(results: StepResult[]): { total: number; passed: number; failed: number } {
  return results.reduce(
    (acc, r) => ({
      total: acc.total + 1,
      passed: acc.passed + (r.pass ? 1 : 0),
      failed: acc.failed + (r.pass ? 0 : 1),
    }),
    { total: 0, passed: 0, failed: 0 },
  );
}

function report(results: StepResult[]): void {
  const summary = summarize(results);
  process.stdout.write('\n=== eval:types report ===\n');
  for (const r of results) {
    const tag = r.pass ? 'PASS' : 'FAIL';
    process.stdout.write(`  [${tag}] ${r.name} (${r.durationMs}ms)\n`);
    if (!r.pass && r.detail) {
      const indented = r.detail
        .split('\n')
        .map((l) => `         ${l}`)
        .join('\n');
      process.stdout.write(`${indented}\n`);
    }
  }
  process.stdout.write(
    `\nTotal: ${summary.total}  Passed: ${summary.passed}  Failed: ${summary.failed}\n`,
  );
}

function main(): void {
  const results: StepResult[] = [];

  results.push(runStep('typecheck (tsc --noEmit)', 'npx', ['--no-install', 'tsc', '--noEmit']));

  results.push(
    runStep('contracts.types-test.ts', 'node', [
      '--test',
      '--experimental-strip-types',
      '--no-warnings',
      'tests/unit/types/contracts.types-test.ts',
    ]),
  );

  results.push(
    runStep('loadability.test.ts', 'node', [
      '--test',
      '--experimental-strip-types',
      '--no-warnings',
      'tests/unit/fixtures/loadability.test.ts',
    ]),
  );

  report(results);
  const summary = summarize(results);
  process.exit(summary.failed === 0 ? 0 : 1);
}

main();
