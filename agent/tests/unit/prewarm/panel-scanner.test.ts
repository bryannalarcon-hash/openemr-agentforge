/**
 * Unit tests for PanelScanner: exact FHIR queries issued, 30-min window
 * filtering, system-token usage, encounter patientId extraction.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  PanelScanner,
  appointmentSearchParams,
  encounterSearchParams,
  LOOKAHEAD_MS,
} from '../../../src/prewarm/panel-scanner.ts';
import { MockFhirClient } from '../../../src/fixtures/mocks/mock-fhir-client.ts';
import { MockTokenSource } from '../../../src/fixtures/mocks/mock-token-source.ts';
import type { RawBundle } from '../../../src/types/fhir.ts';

const FROZEN_NOW = new Date('2026-04-30T10:00:00.000Z');

function bundleOf(...resources: unknown[]): RawBundle {
  return {
    resourceType: 'Bundle',
    type: 'searchset',
    total: resources.length,
    entry: resources.map((r) => ({ resource: r })),
  };
}

function makeAppointmentResource(
  id: string,
  startMs: number,
  status: string = 'booked',
  practitionerId: string = 'prac-anand',
): unknown {
  return {
    resourceType: 'Appointment',
    id,
    status,
    start: new Date(startMs).toISOString(),
    participant: [
      { actor: { reference: `Patient/patient-${id}` } },
      { actor: { reference: `Practitioner/${practitionerId}` } },
    ],
  };
}

function makeEncounterResource(id: string, patientRef: string): unknown {
  return {
    resourceType: 'Encounter',
    id,
    status: 'in-progress',
    subject: { reference: patientRef },
    period: { start: '2026-04-30T09:55:00Z' },
  };
}

test('appointmentSearchParams encodes lower bound as ge<isoNow>', () => {
  const params = appointmentSearchParams(FROZEN_NOW);
  assert.deepEqual(params, { date: 'ge2026-04-30T10:00:00.000Z' });
});

test('encounterSearchParams encodes status=in-progress', () => {
  assert.deepEqual(encounterSearchParams(), { status: 'in-progress' });
});

test('scan issues exactly two FHIR.search calls (Appointment then Encounter)', async () => {
  const fhir = new MockFhirClient();
  const tokens = new MockTokenSource();
  const scanner = new PanelScanner({ fhir, tokens, now: () => FROZEN_NOW });
  await scanner.scan();
  const searches = fhir.calls.filter((c) => c.method === 'search');
  assert.equal(searches.length, 2);
  assert.equal(searches[0]?.args[0], 'Appointment');
  assert.deepEqual(searches[0]?.args[1], { date: 'ge2026-04-30T10:00:00.000Z' });
  assert.equal(searches[1]?.args[0], 'Encounter');
  assert.deepEqual(searches[1]?.args[1], { status: 'in-progress' });
});

test('scan uses the system token, not a user token', async () => {
  const fhir = new MockFhirClient();
  const tokens = new MockTokenSource();
  tokens.systemTokenValue = 'sys-token-prewarm';
  const scanner = new PanelScanner({ fhir, tokens, now: () => FROZEN_NOW });
  await scanner.scan();
  for (const c of fhir.calls.filter((c) => c.method === 'search')) {
    assert.equal(c.args[2], 'sys-token-prewarm');
  }
});

test('scan filters out appointments outside the [now, now+30m] window', async () => {
  const fhir = new MockFhirClient();
  const tokens = new MockTokenSource();
  const inWindow = makeAppointmentResource('a-in', FROZEN_NOW.getTime() + 5 * 60 * 1000);
  const justInsideUpper = makeAppointmentResource(
    'a-edge',
    FROZEN_NOW.getTime() + LOOKAHEAD_MS,
  );
  const tooFar = makeAppointmentResource(
    'a-out',
    FROZEN_NOW.getTime() + LOOKAHEAD_MS + 60 * 1000,
  );
  fhir.search = async (resourceType) => {
    if (resourceType === 'Appointment') {
      return bundleOf(inWindow, justInsideUpper, tooFar);
    }
    return bundleOf();
  };

  const scanner = new PanelScanner({ fhir, tokens, now: () => FROZEN_NOW });
  const result = await scanner.scan();
  const ids = result.appointments.map((a) => a.id).sort();
  assert.deepEqual(ids, ['a-edge', 'a-in']);
});

test('scan extracts patientId from encounter subject.reference', async () => {
  const fhir = new MockFhirClient();
  const tokens = new MockTokenSource();
  fhir.search = async (resourceType) => {
    if (resourceType === 'Encounter') {
      return bundleOf(makeEncounterResource('enc-1', 'Patient/patient-elena-rivera'));
    }
    return bundleOf();
  };
  const scanner = new PanelScanner({ fhir, tokens, now: () => FROZEN_NOW });
  const result = await scanner.scan();
  assert.equal(result.activeEncounters.length, 1);
  assert.equal(result.activeEncounters[0]?.patientId, 'patient-elena-rivera');
});

test('scan handles missing/malformed encounter subject by yielding patientId=null', async () => {
  const fhir = new MockFhirClient();
  const tokens = new MockTokenSource();
  fhir.search = async (resourceType) => {
    if (resourceType === 'Encounter') {
      return bundleOf({
        resourceType: 'Encounter',
        id: 'enc-orphan',
        status: 'in-progress',
        period: { start: '2026-04-30T10:00:00Z' },
      });
    }
    return bundleOf();
  };
  const scanner = new PanelScanner({ fhir, tokens, now: () => FROZEN_NOW });
  const result = await scanner.scan();
  assert.equal(result.activeEncounters.length, 1);
  assert.equal(result.activeEncounters[0]?.patientId, null);
});
