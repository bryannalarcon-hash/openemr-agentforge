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

test('summary-card: cite markers expose the right resourceType per row', async () => {
    // Reason: without these markers the supervisor LLM had no real FHIR
    // ids to cite — every chart-grounded claim came back as <unverified>
    // because the LLM defaulted to citing the Patient resource. Each
    // cite-able row now ends with [cite: <ResourceType>/<id>] so the LLM
    // can lift the citation directly. Pin the resourceType per row type
    // so we don't regress the type<->row mapping.
    const { ctx } = await buildToolContext('patient-elena-rivera');
    const card = buildSummaryCard(ctx.bundle);

    // Patient line carries Patient/<id>, NOT Condition/MedicationRequest/etc.
    assert.match(card, /^Patient:.*\[cite: Patient\/[^\]]+\]/m);

    // Active problems (Condition).
    if (ctx.bundle.conditions.some((c) => c.clinicalStatus === 'active')) {
        assert.match(card, /\[cite: Condition\/[^\]]+\]/);
    }

    // Active medications (MedicationRequest).
    if (ctx.bundle.medications.some((m) => m.status === 'active')) {
        assert.match(card, /\[cite: MedicationRequest\/[^\]]+\]/);
    }

    // Allergies (AllergyIntolerance).
    if (ctx.bundle.allergies.length > 0) {
        assert.match(card, /\[cite: AllergyIntolerance\/[^\]]+\]/);
    }

    // Vitals (Observation) — at least one vital expected for elena.
    if (ctx.bundle.observations.some((o) => o.category === 'vital-signs')) {
        assert.match(card, /\[cite: Observation\/[^\]]+\]/);
    }
});

test('summary-card: cite markers do NOT label the Patient resource for problem/med/allergy/vital rows', async () => {
    // The original failure mode was the LLM citing Patient/<id> for "A1c
    // was 7.4" claims, which the verifier's judge LLM rightly rejected
    // (Patient resources carry name/DOB/sex, not A1c). The card must NOT
    // mislabel a non-demographic row as Patient.
    const { ctx } = await buildToolContext('patient-elena-rivera');
    const card = buildSummaryCard(ctx.bundle);

    // Every cite marker that follows an "Active problems" / "Active
    // medications" / "Allergies" / "Most recent vitals" line should NOT
    // be a Patient/... cite. Walk lines and assert per-section.
    const lines = card.split('\n');
    let section = '';
    for (const line of lines) {
        if (line.startsWith('Active problems')) section = 'problems';
        else if (line.startsWith('Active medications')) section = 'meds';
        else if (line.startsWith('Allergies')) section = 'allergies';
        else if (line.startsWith('Most recent vitals')) section = 'vitals';
        else if (line.startsWith('Recent encounters') || line.startsWith('Bundle source')) section = 'other';
        else if (line.startsWith('- ') && section !== '' && section !== 'other') {
            const m = line.match(/\[cite: ([^/]+)\/[^\]]+\]/);
            if (m) {
                assert.notEqual(m[1], 'Patient',
                    `Line in section "${section}" wrongly cites Patient: ${line}`);
            }
        }
    }
});
