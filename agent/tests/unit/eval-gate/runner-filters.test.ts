/**
 * Lock down the eval-gate runner's tier filters. The recorded tier
 * (rec-*.json) is the load-bearing one — sabotaging the extractor
 * causes recorded rubrics to fail while inline rubrics keep passing.
 * If the filter logic regresses (e.g., a future refactor stops
 * partitioning by id prefix), the CI gate quietly stops being
 * load-bearing and the spec's HARD GATE clause fails silently.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readdirSync } from 'node:fs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..', '..');
const RUNNER = join(REPO, 'tests', 'eval', 'gate', 'runner.ts');
const CASES_DIR = join(REPO, 'tests', 'eval', 'cases');

function listCases(): { inline: number; recorded: number } {
    const files = readdirSync(CASES_DIR).filter((f) => f.endsWith('.json'));
    return {
        inline: files.filter((f) => !f.startsWith('rec-')).length,
        recorded: files.filter((f) => f.startsWith('rec-')).length,
    };
}

function run(args: string[]): { code: number; stdout: string; stderr: string } {
    const r = spawnSync(
        'node',
        ['--experimental-strip-types', '--no-warnings', RUNNER, ...args],
        { encoding: 'utf-8', cwd: REPO },
    );
    return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

test('eval-gate: --inline-only and --recorded-only are mutually exclusive', () => {
    const r = run(['--inline-only', '--recorded-only']);
    assert.equal(r.code, 2,
        'runner must exit 2 when both filters are passed');
});

test('eval-gate: inline-only count matches the cases-dir partition', () => {
    const counts = listCases();
    assert.ok(counts.inline > 0, 'expect at least one inline case');
    const r = run(['--inline-only']);
    // The runner's last stdout line is a JSON envelope that includes
    // cases_total. Parse it.
    const lines = r.stdout.trim().split('\n');
    const envelope = JSON.parse(lines.slice(lines.findIndex((ln) => ln.startsWith('{'))).join('\n')) as { cases_total: number };
    assert.equal(envelope.cases_total, counts.inline,
        '--inline-only must count exactly the non-rec-* cases');
});

test('eval-gate: recorded-only count matches the cases-dir partition', () => {
    const counts = listCases();
    assert.ok(counts.recorded > 0, 'expect at least one recorded case (run npm run eval:record first)');
    const r = run(['--recorded-only']);
    const lines = r.stdout.trim().split('\n');
    const envelope = JSON.parse(lines.slice(lines.findIndex((ln) => ln.startsWith('{'))).join('\n')) as { cases_total: number };
    assert.equal(envelope.cases_total, counts.recorded,
        '--recorded-only must count exactly the rec-* cases');
});

test('eval-gate: full gate runs all cases when no filter is passed', () => {
    const counts = listCases();
    const r = run([]);
    const lines = r.stdout.trim().split('\n');
    const envelope = JSON.parse(lines.slice(lines.findIndex((ln) => ln.startsWith('{'))).join('\n')) as { cases_total: number };
    assert.equal(envelope.cases_total, counts.inline + counts.recorded,
        'no filter → full set');
});
