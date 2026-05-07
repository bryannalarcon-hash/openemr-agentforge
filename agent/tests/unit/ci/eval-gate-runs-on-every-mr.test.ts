/**
 * Spec Req 6 / HARD GATE — eval-gate must run on every merge request,
 * not just MRs that touch agent/** or .gitlab-ci.yml.
 *
 * Background (memory-bank/spec_audit.md, memory-bank/techContext.md
 * §CI "Open hole"): the spec text reads
 *
 *   "The build must fail if any [rubric] category regresses by more
 *    than 5% or drops below the pass threshold."
 *
 * and the HARD GATE addendum:
 *
 *   "We will introduce a small regression and confirm your CI gate
 *    fails. If the eval gate does not block the regression, the
 *    Week 2 build does not pass."
 *
 * Today the eval-gate stage in .gitlab-ci.yml gates on
 *   rules:
 *     - if: $CI_PIPELINE_SOURCE == "merge_request_event"
 *       changes:
 *         - agent/**
 *         - .gitlab-ci.yml
 *
 * A PHP-only MR (interface/.../*.php with no agent or yml change)
 * gets an empty pipeline, "Pipelines must succeed" trivially passes,
 * and a hypothetical regression in PHP code (e.g. a session-tracker
 * change that breaks accept_db) ships unblocked. Real spec violation
 * even if the practical risk is low.
 *
 * This test is a static-analysis check on the YAML — it asserts the
 * eval-gate stage's `rules` either omit a path-restrictive `changes:`
 * filter, or include a fallback rule that runs on every MR. Either
 * shape closes the spec hole.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..', '..');
const CI_PATH = join(REPO_ROOT, '.gitlab-ci.yml');

interface YamlBlock {
    name: string;
    body: string;
}

/** Split the GitLab CI YAML into top-level job blocks. We don't use a
 *  YAML parser because the only thing under test is "does this stage's
 *  rules include a path filter or not" — string-level scan is enough. */
function readJobs(): YamlBlock[] {
    const text = readFileSync(CI_PATH, 'utf8');
    const lines = text.split('\n');
    const blocks: YamlBlock[] = [];
    let currentName: string | null = null;
    let currentBody: string[] = [];
    for (const line of lines) {
        // Top-level job/stage keys are unindented and end with a colon
        // (e.g. "eval-gate:"). Skip the document-level keys we know:
        // default, stages, variables, and the YAML anchor (.agent_setup).
        const m = /^([A-Za-z][A-Za-z0-9_-]*):\s*$/.exec(line);
        if (m && !['default', 'stages', 'variables'].includes(m[1]!)) {
            if (currentName !== null) {
                blocks.push({ name: currentName, body: currentBody.join('\n') });
            }
            currentName = m[1]!;
            currentBody = [];
            continue;
        }
        if (currentName !== null) {
            currentBody.push(line);
        }
    }
    if (currentName !== null) {
        blocks.push({ name: currentName, body: currentBody.join('\n') });
    }
    return blocks;
}

/** Extract just the `rules:` block from a YAML job body — everything
 *  from the `rules:` line up to the next dedent (or end of body).
 *  Non-rules `changes:` / `when:` keys (e.g. `artifacts.when: always`)
 *  must not influence this assertion. */
function extractRulesBlock(jobBody: string): string {
    const lines = jobBody.split('\n');
    const startIdx = lines.findIndex((l) => /^\s*rules:\s*$/.test(l));
    if (startIdx === -1) return '';
    // Indent of the `rules:` key — its children are deeper-indented;
    // the block ends when we see a line at <= this indent that isn't blank.
    const rulesIndent = (/^(\s*)rules:/.exec(lines[startIdx]!)?.[1] ?? '').length;
    const out: string[] = [];
    for (let i = startIdx + 1; i < lines.length; i++) {
        const line = lines[i]!;
        if (line.trim() === '') { out.push(line); continue; }
        const indent = (/^(\s*)/.exec(line)?.[1] ?? '').length;
        if (indent <= rulesIndent) break;
        out.push(line);
    }
    return out.join('\n');
}

test('Spec Req 6 / HARD GATE: GitHub workflow has no `paths:` filter on pull_request / push', () => {
    // Companion to the GitLab CI assertion below. The repo also ships
    // .github/workflows/agent-eval.yml (kept for portability if a
    // downstream fork runs on GitHub instead of GitLab). The spec hole
    // would reopen there — a PHP-only PR with `paths: [agent/**, …]`
    // doesn't trigger the workflow, so the eval-gate doesn't fire.
    // Drop the `paths:` arrays under both `pull_request:` and `push:`
    // so every PR / mainline push runs the gate.
    const ghPath = join(REPO_ROOT, '.github', 'workflows', 'agent-eval.yml');
    const text = readFileSync(ghPath, 'utf8');
    // The `paths:` keys are 4-space-indented children of pull_request
    // / push (which are 2-space-indented under `on:`). Match either.
    const hasPathsFilter = /^\s{4}paths:\s*$/m.test(text);
    assert.equal(hasPathsFilter, false,
        '.github/workflows/agent-eval.yml must NOT carry a `paths:` filter '
        + 'under pull_request or push triggers — see .gitlab-ci.yml for the '
        + 'rationale (HARD GATE must fire on PHP-only PRs too).');
});

test('Spec Req 6 / HARD GATE: eval-gate stage runs on every merge request', () => {
    const jobs = readJobs();
    const evalGate = jobs.find((j) => j.name === 'eval-gate');
    assert.ok(evalGate, `.gitlab-ci.yml must declare an "eval-gate" job. found jobs: ${jobs.map((j) => j.name).join(', ')}`);

    // The job must trigger on every merge_request_event AND every push to
    // master/main. Concretely: the RULES block (NOT artifacts or any
    // other unrelated `when: always` directive) must NOT carry a
    // `changes:` filter that scopes which paths trigger the gate. A
    // changes filter restricts to agent/**, .gitlab-ci.yml, etc. — and
    // that's exactly the open hole we're closing here.
    //
    // Acceptable shapes:
    //   1. No `changes:` clause anywhere in the rules block (most common).
    //   2. A fallback rule with `when: always` and no `changes:` filter —
    //      so even when the path-restricted rule misses, the fallback
    //      still triggers the job.
    const rulesBlock = extractRulesBlock(evalGate!.body);
    assert.ok(rulesBlock.length > 0,
        'eval-gate must declare a `rules:` block (otherwise it never runs)');
    const hasChangesFilter = /^\s*changes:/m.test(rulesBlock);
    const hasWhenAlwaysFallback = /^\s*-\s*when:\s*always\s*$/m.test(rulesBlock);
    assert.ok(
        !hasChangesFilter || hasWhenAlwaysFallback,
        'eval-gate rules must NOT scope to specific paths via `changes:`. '
        + 'A PHP-only MR currently produces an empty pipeline and trivially '
        + 'passes the "must succeed" project gate. Drop the `changes:` filter '
        + 'on the eval-gate stage so every MR runs the rubrics, or add a '
        + '`- when: always` fallback rule. '
        + '(memory-bank/spec_audit.md §Req 6 / HARD GATE)\n\n'
        + 'rules block was:\n' + rulesBlock,
    );
});
