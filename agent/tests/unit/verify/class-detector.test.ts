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

test('detectClaimClass: single-citation, no field → class-b (semantic judge)', () => {
  // The LLM frequently omits `field` since the SFA schema marks it
  // optional. Routing those to Class A would just bail with
  // "class-a requires citation.field to be set" and silently drop the
  // citation. The semantic judge can verify the claim against the cited
  // resource directly without a field path.
  const c: Citation = {
    resourceType: 'Patient',
    resourceId: 'patient-1',
    claim: 'female',
  };
  assert.equal(detectClaimClass(c, { siblings: [c] }), 'class-b-derived');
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

test('detectClaimClass: code.coding.0.display field → class-b (paraphrase route)', () => {
  // List-shaped answers (problem list, allergy list, procedures list) cite
  // the SNOMED display string. Class A would compare literally and reject
  // any sane paraphrase; route to the semantic judge instead.
  const c: Citation = {
    resourceType: 'Condition',
    resourceId: 'cond-1',
    claim: 'Type 2 diabetes',
    field: 'code.coding.0.display',
  };
  assert.equal(detectClaimClass(c, { siblings: [c] }), 'class-b-derived');
});

test('detectClaimClass: bare .display field → class-b (paraphrase route)', () => {
  const c: Citation = {
    resourceType: 'Condition',
    resourceId: 'cond-2',
    claim: 'Hypertension',
    field: 'code.text',
  };
  assert.equal(detectClaimClass(c, { siblings: [c] }), 'class-b-derived');
});

test('detectClaimClass: .display field on a multi-resource claim still → class-b', () => {
  // Display-field heuristic + multi-resource heuristic both point to B; B wins.
  const a: Citation = {
    resourceType: 'Condition',
    resourceId: 'cond-3',
    claim: 'multiple long-standing problems',
    field: 'code.coding.0.display',
  };
  const b: Citation = {
    ...a,
    resourceId: 'cond-4',
  };
  assert.equal(detectClaimClass(a, { siblings: [a, b] }), 'class-b-derived');
});

test('detectClaimClass: numeric-value field stays class-a (display heuristic does NOT overshoot)', () => {
  // valueQuantity.value is a number, not a display string — Class A is
  // correct here. Verifies the regex doesn't accidentally match anything
  // ending in numeric path segments.
  const c: Citation = {
    resourceType: 'Observation',
    resourceId: 'obs-1',
    claim: 'A1c = 7.4',
    field: 'valueQuantity.value',
  };
  assert.equal(detectClaimClass(c, { siblings: [c] }), 'class-a-direct');
});

test('detectClaimClass: code field stays class-a (codes must match exactly)', () => {
  // SNOMED/LOINC codes are stable identifiers — strict equality is the
  // right check. The display-route heuristic must NOT cover them.
  const c: Citation = {
    resourceType: 'Condition',
    resourceId: 'cond-5',
    claim: '44054006',
    field: 'code.coding.0.code',
  };
  assert.equal(detectClaimClass(c, { siblings: [c] }), 'class-a-direct');
});

test('detectClaimClass: clinicalStatus enum field stays class-a', () => {
  const c: Citation = {
    resourceType: 'Condition',
    resourceId: 'cond-6',
    claim: 'active',
    field: 'clinicalStatus.coding.0.code',
  };
  assert.equal(detectClaimClass(c, { siblings: [c] }), 'class-a-direct');
});

test('detectClaimClass: source_type=document → class-document (wins over field)', () => {
  // Even with a `field` set (which would otherwise route to class-a), a
  // document-sourced citation must NEVER fall through to a FHIR refetch.
  const c: Citation = {
    resourceType: 'DocumentReference',
    resourceId: 'doc-123',
    claim: 'Hemoglobin 14.5 g/dL',
    source_type: 'document',
    quote_or_value: '14.5',
    field: 'fields.0.value', // not load-bearing for class-document
  };
  assert.equal(detectClaimClass(c, { siblings: [c] }), 'class-document');
});

test('detectClaimClass: source_type=guideline → class-guideline', () => {
  const c: Citation = {
    resourceType: 'Guideline',
    resourceId: 'uspstf-statin-2022',
    claim: 'recommends statin therapy for primary prevention',
    source_type: 'guideline',
    field_or_chunk_id: 'uspstf-statin-2022#3',
    quote_or_value: 'recommend statin therapy',
  };
  assert.equal(detectClaimClass(c, { siblings: [c] }), 'class-guideline');
});
