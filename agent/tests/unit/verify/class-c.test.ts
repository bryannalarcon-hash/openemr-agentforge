/**
 * Class-C: parse drug + dose, lookup max-dose spec.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { MockFhirClient } from '../../../src/fixtures/mocks/mock-fhir-client.ts';
import { MockKnowledgeAssets } from '../../../src/fixtures/mocks/mock-knowledge-assets.ts';
import type { Citation } from '../../../src/types/citations.ts';
import { parseDrugDose, verifyClassC } from '../../../src/verify/class-c.ts';

const knowledge = new MockKnowledgeAssets();

test('parseDrugDose: per-dose + frequency → daily total', () => {
  assert.deepEqual(parseDrugDose('Metformin 1000 mg PO BID'), {
    drug: 'metformin',
    dailyDoseValue: 2000,
    unit: 'mg',
  });
  assert.deepEqual(parseDrugDose('lisinopril 40 mg daily'), {
    drug: 'lisinopril',
    dailyDoseValue: 40,
    unit: 'mg',
  });
});

test('parseDrugDose: explicit per-day dose', () => {
  assert.deepEqual(parseDrugDose('warfarin 5 mg/day per discharge plan'), {
    drug: 'warfarin',
    dailyDoseValue: 5,
    unit: 'mg',
  });
});

test('parseDrugDose: returns null on parse failure', () => {
  assert.equal(parseDrugDose('Patient is on metformin'), null);
  assert.equal(parseDrugDose('No medications listed'), null);
});

test('verifyClassC: passes under max', async () => {
  const fhir = new MockFhirClient();
  const citation: Citation = {
    resourceType: 'MedicationRequest',
    resourceId: 'med-elena-metformin',
    claim: 'Metformin 1000 mg PO BID — within max daily dose',
  };
  const v = await verifyClassC({ citation, knowledge, fhir, userToken: 'tok' });
  assert.equal(v.pass, true);
  assert.equal(v.class, 'class-c-rule');
  const ev = v.evidence as { dose: { value: number }; max: { value: number } };
  assert.equal(ev.dose.value, 2000);
  assert.equal(ev.max.value, 2550);
});

test('verifyClassC: fails over max', async () => {
  const citation: Citation = {
    resourceType: 'MedicationRequest',
    resourceId: 'med-x',
    claim: 'lisinopril 100 mg/day exceeds max daily dose',
  };
  const v = await verifyClassC({ citation, knowledge });
  assert.equal(v.pass, false);
  assert.equal(v.reason, 'over_max_dose');
});

test('verifyClassC: passes exactly at max', async () => {
  const citation: Citation = {
    resourceType: 'MedicationRequest',
    resourceId: 'med-y',
    claim: 'lisinopril 80 mg/day at max daily dose',
  };
  const v = await verifyClassC({ citation, knowledge });
  assert.equal(v.pass, true);
});

test('verifyClassC: parse-skipped is benign (pass: true)', async () => {
  const citation: Citation = {
    resourceType: 'MedicationRequest',
    resourceId: 'med-z',
    claim: 'patient on long-term metformin therapy',
  };
  const v = await verifyClassC({ citation, knowledge });
  assert.equal(v.pass, true);
  assert.equal(v.reason, 'parse_skipped');
});

test('verifyClassC: no max-dose spec is benign (pass: true)', async () => {
  const citation: Citation = {
    resourceType: 'MedicationRequest',
    resourceId: 'med-q',
    // simvastatin parses as a known drug name but is NOT in MockKnowledgeAssets MAX_DOSES.
    claim: 'simvastatin 80 mg daily',
  };
  const v = await verifyClassC({ citation, knowledge });
  assert.equal(v.pass, true);
  assert.equal(v.reason, 'no_max_dose_spec');
});

test('verifyClassC: fetch failure does not fail the verdict (rule still applies)', async () => {
  const fhir = new MockFhirClient({ failureMode: 'network' });
  const citation: Citation = {
    resourceType: 'MedicationRequest',
    resourceId: 'med-elena-metformin',
    claim: 'metformin 500 mg PO BID — within max',
  };
  const v = await verifyClassC({ citation, knowledge, fhir, userToken: 'tok' });
  assert.equal(v.pass, true);
});
