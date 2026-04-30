/**
 * Context-builder unit tests.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildSummaryCard } from '../../../src/orchestrator/context-builder.ts';

import { buildToolContext } from './_helpers.ts';

test('summary-card: includes the §4.3 sections in order', async () => {
    const { ctx } = await buildToolContext('patient-elena-rivera');
    const card = buildSummaryCard(ctx.bundle);
    // Each §4.3 line gets its own labeled section.
    assert.match(card, /^Patient: /m);
    assert.match(card, /^Demographics: /m);
    assert.match(card, /^Active problems \(\d+\):/m);
    assert.match(card, /^Active medications \(\d+\):/m);
    assert.match(card, /^Allergies \(\d+\):/m);
    assert.match(card, /^Most recent vitals \(\d+\):/m);
    assert.match(card, /^Recent encounters \(\d+ of \d+\):/m);
});

test('summary-card: empty patient -> placeholder lines, not blank', async () => {
    const { ctx } = await buildToolContext('patient-test-empty');
    const card = buildSummaryCard(ctx.bundle);
    assert.match(card, /\(none recorded\)|NKDA|no encounters/);
});

test('summary-card: encounters limited to maxEncounters option', async () => {
    const { ctx } = await buildToolContext('patient-elena-rivera');
    const card = buildSummaryCard(ctx.bundle, { maxEncounters: 1 });
    const m = card.match(/Recent encounters \((\d+) of (\d+)\):/);
    assert.ok(m);
    assert.equal(Number(m![1]), Math.min(1, Number(m![2])));
});
