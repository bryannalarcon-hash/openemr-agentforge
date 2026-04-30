/**
 * Class-detector heuristics — `field` set → A, multi-resource same claim
 * → B, knowledge-asset resourceType + dose-shaped claim → C.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Citation } from '../../../src/types/citations.ts';
import { detectClaimClass } from '../../../src/verify/class-detector.ts';

test('detectClaimClass: field set → class-a', () => {
  const c: Citation = {
    resourceType: 'Observation',
    resourceId: 'obs-elena-a1c-2025-03',
    claim: 'valueQuantity.value = 7.1',
    field: 'valueQuantity.value',
  };
  assert.equal(detectClaimClass(c, { siblings: [c] }), 'class-a-direct');
});

test('detectClaimClass: same claim text across multiple resources → class-b', () => {
  const a: Citation = {
    resourceType: 'Observation',
    resourceId: 'obs-1',
    claim: 'A1c trended downward over the past 9 months',
  };
  const b: Citation = {
    resourceType: 'Observation',
    resourceId: 'obs-2',
    claim: 'A1c trended downward over the past 9 months',
  };
  const c: Citation = {
    resourceType: 'Observation',
    resourceId: 'obs-3',
    claim: 'A1c trended downward over the past 9 months',
  };
  assert.equal(detectClaimClass(a, { siblings: [a, b, c] }), 'class-b-derived');
});

test('detectClaimClass: MedicationRequest + dose claim → class-c', () => {
  const c: Citation = {
    resourceType: 'MedicationRequest',
    resourceId: 'med-elena-metformin',
    claim: 'Metformin 1000 mg PO BID — exceeds the recommended max dose',
  };
  assert.equal(detectClaimClass(c), 'class-c-rule');
});

test('detectClaimClass: MedicationRequest + dose claim wins over field set', () => {
  // Class C is checked first; even when field is set, a dose-comparison
  // claim should rule-engine.
  const c: Citation = {
    resourceType: 'MedicationRequest',
    resourceId: 'med-x',
    claim: 'lisinopril 100 mg/day exceeds maximum daily dose',
    field: 'dosageInstruction.0.doseAndRate.0.doseQuantity.value',
  };
  assert.equal(detectClaimClass(c), 'class-c-rule');
});

test('detectClaimClass: single-citation, no field → defaults to class-a', () => {
  const c: Citation = {
    resourceType: 'Patient',
    resourceId: 'patient-1',
    claim: 'female',
  };
  assert.equal(detectClaimClass(c, { siblings: [c] }), 'class-a-direct');
});

test('detectClaimClass: MedicationRequest with non-dose claim falls through to class-a', () => {
  const c: Citation = {
    resourceType: 'MedicationRequest',
    resourceId: 'med-elena-metformin',
    claim: 'metformin started 2024-12-01',
    field: 'authoredOn',
  };
  assert.equal(detectClaimClass(c), 'class-a-direct');
});
