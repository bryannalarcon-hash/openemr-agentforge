/**
 * Fixture loadability tests:
 *   1. Each of the 5 fixture patient JSON files parses as a valid
 *      RawBundle (resourceType === 'Bundle', has at least one entry).
 *   2. MockFhirClient.fetchSummaryBundle(<patientId>) returns the same
 *      bundle for each fixture patient.
 *   3. MockPatientContextLoader.load() projects the bundle into a typed
 *      PatientBundle whose patient.id matches the requested PatientId.
 *   4. Branded-ID constructors throw InvalidIdError on bad input.
 *
 * @package   AgentForge
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  FIXTURE_PATIENT_IDS,
  MockFhirClient,
  MockPatientContextLoader,
  fixturePatientPath,
} from '../../../src/fixtures/index.ts';
import {
  InvalidIdError,
  patientId,
  siteId,
  userId,
  type RawBundle,
} from '../../../src/types/index.ts';

for (const id of FIXTURE_PATIENT_IDS) {
  test(`fixture ${id} parses as a valid RawBundle`, () => {
    const raw = JSON.parse(readFileSync(fixturePatientPath(id), 'utf8')) as RawBundle;
    assert.equal(raw.resourceType, 'Bundle');
    assert.ok(Array.isArray(raw.entry), 'bundle has entry array');
    assert.ok((raw.entry?.length ?? 0) >= 1, 'bundle has at least one entry');
    const patient = raw.entry?.find((e) => {
      const r = e.resource as { resourceType?: string; id?: string } | null;
      return r?.resourceType === 'Patient';
    });
    assert.ok(patient, 'bundle contains a Patient resource');
    const patientResource = patient!.resource as { id: string };
    assert.equal(patientResource.id, id);
  });

  test(`MockFhirClient.fetchSummaryBundle returns fixture for ${id}`, async () => {
    const fhir = new MockFhirClient();
    const bundle = await fhir.fetchSummaryBundle(patientId(id), 'token');
    assert.equal(bundle.resourceType, 'Bundle');
    const patient = bundle.entry?.find((e) => {
      const r = e.resource as { resourceType?: string } | null;
      return r?.resourceType === 'Patient';
    });
    assert.ok(patient);
    assert.equal((patient!.resource as { id: string }).id, id);
  });

  test(`MockPatientContextLoader projects ${id} into a PatientBundle`, async () => {
    const loader = new MockPatientContextLoader();
    const bundle = await loader.load({
      site: siteId('site-default'),
      userId: userId('user-default'),
      userToken: 'token',
      patientId: patientId(id),
    });
    assert.equal(bundle.patient.id, id);
    assert.ok(typeof bundle.meta.fetchedAt === 'string');
    assert.equal(bundle.meta.site, 'site-default');
  });
}

test('patientId() rejects empty string', () => {
  assert.throws(() => patientId(''), InvalidIdError);
});

test('patientId() rejects non-string', () => {
  assert.throws(() => patientId(123 as unknown), InvalidIdError);
});

test('patientId() rejects whitespace', () => {
  assert.throws(() => patientId('   '), InvalidIdError);
});

test('patientId() rejects characters outside the FHIR id grammar', () => {
  assert.throws(() => patientId('bad id with spaces'), InvalidIdError);
  assert.throws(() => patientId('bad/slashes'), InvalidIdError);
});

test('patientId() accepts valid ids', () => {
  assert.equal(patientId('patient-elena-rivera'), 'patient-elena-rivera');
  assert.equal(patientId('123'), '123');
  assert.equal(patientId('a.b_c-d'), 'a.b_c-d');
});
