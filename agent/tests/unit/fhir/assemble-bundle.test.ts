/**
 * Unit tests for assemblePatientBundle. Drives the composer with
 * synthetic raw bundles to confirm:
 *   - it accepts a single combined bundle OR an array of per-type bundles
 *   - sourceVersionIds is populated from each resource's meta.versionId
 *   - DocumentReference linkage attaches docRefIds to the matching encounter
 *   - missing Patient throws (the §4.3 PatientBundle requires one)
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { assemblePatientBundle } from '../../../src/fhir/assemble-bundle.ts';
import type { RawBundle } from '../../../src/types/fhir.ts';
import { siteId } from '../../../src/types/ids.ts';

function bundleOf(...resources: unknown[]): RawBundle {
  return {
    resourceType: 'Bundle',
    type: 'collection',
    total: resources.length,
    entry: resources.map((resource) => ({ resource })),
  };
}

test('assemblePatientBundle composes 7 raw bundles into a PatientBundle', () => {
  const bundles: RawBundle[] = [
    bundleOf({
      resourceType: 'Patient',
      id: 'p-1',
      meta: { versionId: '1' },
      name: [{ family: 'D', given: ['J'] }],
      gender: 'male',
      birthDate: '1970-01-01',
    }),
    bundleOf({
      resourceType: 'Condition',
      id: 'c-1',
      meta: { versionId: '2' },
      code: { coding: [{ code: 'X' }] },
      clinicalStatus: { coding: [{ code: 'active' }] },
    }),
    bundleOf({
      resourceType: 'MedicationRequest',
      id: 'm-1',
      meta: { versionId: '3' },
      status: 'active',
      medicationCodeableConcept: { coding: [{ code: 'rx' }] },
    }),
    bundleOf({
      resourceType: 'AllergyIntolerance',
      id: 'a-1',
      meta: { versionId: '4' },
      code: { coding: [{ code: 'pcn' }] },
    }),
    bundleOf({
      resourceType: 'Observation',
      id: 'o-1',
      meta: { versionId: '5' },
      code: { coding: [{ code: 'A1c' }] },
      category: [{ coding: [{ code: 'laboratory' }] }],
      effectiveDateTime: '2025-01-01',
      valueQuantity: { value: 7.0 },
    }),
    bundleOf({
      resourceType: 'Encounter',
      id: 'e-1',
      meta: { versionId: '6' },
      class: { code: 'AMB' },
      period: { start: '2025-01-01' },
    }),
    bundleOf({
      resourceType: 'DocumentReference',
      id: 'd-1',
      meta: { versionId: '7' },
      content: [{ attachment: { contentType: 'text/plain' } }],
      context: { encounter: [{ reference: 'Encounter/e-1' }] },
    }),
  ];

  const result = assemblePatientBundle(bundles, {
    site: siteId('site-A'),
    now: () => new Date('2025-04-30T12:00:00Z'),
    ttlSeconds: 600,
  });

  assert.equal(result.patient.id, 'p-1');
  assert.equal(result.conditions.length, 1);
  assert.equal(result.medications.length, 1);
  assert.equal(result.allergies.length, 1);
  assert.equal(result.observations.length, 1);
  assert.equal(result.encounters.length, 1);
  assert.deepEqual(result.encounters[0]!.documentReferenceIds, ['d-1']);

  assert.equal(result.meta.site, 'site-A');
  assert.equal(result.meta.fetchedAt, '2025-04-30T12:00:00.000Z');
  assert.equal(result.meta.ttlExpiresAt, '2025-04-30T12:10:00.000Z');
  assert.equal(result.meta.sourceVersionIds['Patient/p-1'], '1');
  assert.equal(result.meta.sourceVersionIds['Condition/c-1'], '2');
  assert.equal(result.meta.sourceVersionIds['MedicationRequest/m-1'], '3');
  assert.equal(result.meta.sourceVersionIds['DocumentReference/d-1'], '7');
});

test('assemblePatientBundle accepts a single combined bundle', () => {
  const single: RawBundle = bundleOf(
    {
      resourceType: 'Patient',
      id: 'p-2',
      meta: { versionId: '9' },
      name: [{ family: 'X', given: [] }],
    },
    {
      resourceType: 'Condition',
      id: 'c-9',
      code: { coding: [{ code: 'Y' }] },
      clinicalStatus: { coding: [{ code: 'active' }] },
    },
  );
  const result = assemblePatientBundle(single);
  assert.equal(result.patient.id, 'p-2');
  assert.equal(result.conditions.length, 1);
});

test('assemblePatientBundle throws when no Patient resource is present', () => {
  assert.throws(
    () => assemblePatientBundle(bundleOf({ resourceType: 'Condition', id: 'c-1' })),
    /no Patient resource/,
  );
});
