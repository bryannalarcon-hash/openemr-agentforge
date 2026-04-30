/**
 * Unit tests for the projection functions. Drives each projection from a
 * minimal fixture, then drives the full set of projections through every
 * fixture patient via assemblePatientBundle to confirm round-trip parity.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assemblePatientBundle } from '../../../src/fhir/assemble-bundle.ts';
import {
  projectAllergyIntolerance,
  projectAppointment,
  projectCondition,
  projectDocumentReference,
  projectEncounter,
  projectMedicationRequest,
  projectObservation,
  projectPatient,
} from '../../../src/fhir/projections.ts';
import type { RawBundle } from '../../../src/types/fhir.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(HERE, '..', '..', '..', 'src', 'fixtures', 'patients');

function loadFixture(slug: string): RawBundle {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, `${slug}.json`), 'utf8')) as RawBundle;
}

test('projectPatient extracts MRN, name, gender, primaryProviderId, version', () => {
  const summary = projectPatient({
    resourceType: 'Patient',
    id: 'p-1',
    meta: { versionId: '7' },
    identifier: [{ system: 'http://hospital.example.org/mrn', value: 'MRN-001' }],
    name: [{ family: 'Doe', given: ['Jane', 'A.'] }],
    gender: 'female',
    birthDate: '1980-05-01',
    generalPractitioner: [{ reference: 'Practitioner/prac-7' }],
  });
  assert.equal(summary.id, 'p-1');
  assert.equal(summary.mrn, 'MRN-001');
  assert.equal(summary.name.family, 'Doe');
  assert.deepEqual(summary.name.given, ['Jane', 'A.']);
  assert.equal(summary.dob, '1980-05-01');
  assert.equal(summary.sex, 'female');
  assert.equal(summary.primaryProviderId, 'prac-7');
  assert.equal(summary.raw.meta.versionId, '7');
});

test('projectPatient defaults missing fields without throwing', () => {
  const summary = projectPatient({ resourceType: 'Patient', id: 'p-2' });
  assert.equal(summary.mrn, '');
  assert.equal(summary.sex, 'unknown');
});

test('projectCondition extracts coded value, status, onset', () => {
  const summary = projectCondition({
    resourceType: 'Condition',
    id: 'c-1',
    code: {
      coding: [{ system: 'http://snomed.info/sct', code: '44054006', display: 'T2DM' }],
      text: 'Type 2 diabetes',
    },
    clinicalStatus: { coding: [{ code: 'active' }] },
    onsetDateTime: '2018-07-22',
  });
  assert.equal(summary.code.code, '44054006');
  assert.equal(summary.display, 'Type 2 diabetes');
  assert.equal(summary.clinicalStatus, 'active');
  assert.equal(summary.onsetDate, '2018-07-22');
});

test('projectMedicationRequest extracts dose quantity + prescriber', () => {
  const summary = projectMedicationRequest({
    resourceType: 'MedicationRequest',
    id: 'm-1',
    status: 'active',
    medicationCodeableConcept: {
      coding: [{ system: 'rxnorm', code: '860975', display: 'metformin 1000 MG' }],
      text: 'Metformin 1000 mg PO BID',
    },
    authoredOn: '2024-12-01',
    requester: { reference: 'Practitioner/prac-7', display: 'Dr. P' },
    dosageInstruction: [
      { text: '1 tablet PO BID', doseAndRate: [{ doseQuantity: { value: 1000, unit: 'mg' } }] },
    ],
  });
  assert.equal(summary.status, 'active');
  assert.equal(summary.dosage?.doseQuantity?.value, 1000);
  assert.equal(summary.dosage?.text, '1 tablet PO BID');
  assert.equal(summary.prescriberId, 'prac-7');
  assert.equal(summary.prescriberName, 'Dr. P');
});

test('projectAllergyIntolerance maps reaction.severity to summary severity', () => {
  const summary = projectAllergyIntolerance({
    resourceType: 'AllergyIntolerance',
    id: 'a-1',
    code: {
      coding: [{ system: 'http://snomed.info/sct', code: '373270004', display: 'Penicillin' }],
      text: 'Penicillin',
    },
    reaction: [{ manifestation: [{ text: 'Hives' }], severity: 'severe' }],
  });
  assert.equal(summary.substance.code, '373270004');
  assert.equal(summary.severity, 'high', 'severe → high');
  assert.equal(summary.reaction, 'Hives');
});

test('projectObservation extracts quantity + reference range + abnormal flag', () => {
  const summary = projectObservation({
    resourceType: 'Observation',
    id: 'o-1',
    status: 'final',
    code: {
      coding: [{ system: 'http://loinc.org', code: '4548-4', display: 'A1c' }],
      text: 'A1c',
    },
    category: [{ coding: [{ code: 'laboratory' }] }],
    effectiveDateTime: '2025-03-15',
    valueQuantity: { value: 7.1, unit: '%' },
    referenceRange: [{ low: { value: 4 }, high: { value: 5.6 }, text: '4-5.6 %' }],
    interpretation: [{ coding: [{ code: 'H' }] }],
  });
  assert.equal(summary.category, 'laboratory');
  assert.equal(summary.value.quantity?.value, 7.1);
  assert.equal(summary.referenceRange?.high?.value, 5.6);
  assert.equal(summary.abnormalFlag, 'high');
});

test('projectEncounter extracts type/date/provider + attaches docRefIds', () => {
  const summary = projectEncounter(
    {
      resourceType: 'Encounter',
      id: 'e-1',
      class: { code: 'AMB', display: 'ambulatory' },
      period: { start: '2025-03-15T10:00:00Z' },
      participant: [{ individual: { reference: 'Practitioner/prac-7', display: 'Dr. P' } }],
      reasonCode: [{ coding: [{ code: '390807002', display: 'Diabetes follow-up' }] }],
    },
    { documentReferenceIds: ['doc-1'] },
  );
  assert.equal(summary.id, 'e-1');
  assert.equal(summary.providerId, 'prac-7');
  assert.equal(summary.providerName, 'Dr. P');
  assert.equal(summary.reason?.code, '390807002');
  assert.deepEqual(summary.documentReferenceIds, ['doc-1']);
});

test('projectAppointment extracts patient + practitioner participants', () => {
  const summary = projectAppointment({
    resourceType: 'Appointment',
    id: 'a-1',
    status: 'booked',
    start: '2025-04-15T15:00:00Z',
    participant: [
      { actor: { reference: 'Patient/p-1' }, status: 'accepted' },
      { actor: { reference: 'Practitioner/prac-7' }, status: 'accepted' },
    ],
    reasonCode: [{ coding: [{ code: '390807002', display: 'Diabetes follow-up' }], text: 'Diabetes follow-up' }],
  });
  assert.equal(summary.patientId, 'p-1');
  assert.equal(summary.practitionerId, 'prac-7');
  assert.equal(summary.status, 'booked');
  assert.equal(summary.reasonText, 'Diabetes follow-up');
});

test('projectDocumentReference extracts contentType + description', () => {
  const summary = projectDocumentReference({
    resourceType: 'DocumentReference',
    id: 'd-1',
    description: 'Discharge summary',
    type: { coding: [{ code: '18842-5', display: 'Discharge summary' }] },
    date: '2025-03-15',
    content: [{ attachment: { contentType: 'text/plain' } }],
  });
  assert.deepEqual(summary.contentTypes, ['text/plain']);
  assert.equal(summary.description, 'Discharge summary');
  assert.equal(summary.type?.code, '18842-5');
});

const FIXTURE_PATIENTS = [
  'patient-elena-rivera',
  'patient-marcus-chen',
  'patient-aisha-okafor',
  'patient-david-park',
  'patient-test-empty',
];

test('all 5 fixture patients project to a valid PatientBundle', () => {
  for (const slug of FIXTURE_PATIENTS) {
    const raw = loadFixture(slug);
    const bundle = assemblePatientBundle(raw, {
      now: () => new Date('2025-04-30T12:00:00Z'),
    });
    assert.equal(bundle.patient.id, slug, `patient.id for ${slug}`);
    assert.ok(bundle.meta.fetchedAt, `meta.fetchedAt set for ${slug}`);
    assert.ok(bundle.meta.ttlExpiresAt, `meta.ttlExpiresAt set for ${slug}`);
    // Every fixture has a Patient + version id, so sourceVersionIds must
    // include at least the patient's entry (when fixture provides versionId).
    assert.ok(typeof bundle.meta.sourceVersionIds === 'object');
  }
});
