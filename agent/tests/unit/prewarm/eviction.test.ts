/**
 * Unit tests for evictForAppointment + endOfShiftSweep:
 *  - terminal-status detection covers fulfilled + noshow only
 *  - end-of-shift sweep clears tracked entries not in active panel
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  endOfShiftSweep,
  evictForAppointment,
  isTerminalAppointment,
  TERMINAL_APPOINTMENT_STATUSES,
} from '../../../src/prewarm/eviction.ts';
import { MockSummaryCache } from '../../../src/fixtures/mocks/mock-summary-cache.ts';
import {
  appointmentId,
  patientId,
  practitionerId,
  siteId,
  userId,
} from '../../../src/types/ids.ts';
import type { AppointmentSummary } from '../../../src/types/fhir.ts';

const SITE = siteId('site-default');
const UID = userId('dr-chen');
const PID = patientId('patient-elena-rivera');
const APPT = appointmentId('appt-42');

function buildAppointment(status: AppointmentSummary['status']): AppointmentSummary {
  return {
    id: APPT,
    patientId: PID,
    practitionerId: practitionerId('prac-anand'),
    start: '2026-04-30T10:30:00Z',
    status,
    raw: { resourceType: 'Appointment', id: APPT, meta: { versionId: '1' } },
  };
}

test('TERMINAL_APPOINTMENT_STATUSES is exactly {fulfilled, noshow}', () => {
  assert.equal(TERMINAL_APPOINTMENT_STATUSES.size, 2);
  assert.ok(TERMINAL_APPOINTMENT_STATUSES.has('fulfilled'));
  assert.ok(TERMINAL_APPOINTMENT_STATUSES.has('noshow'));
});

test('isTerminalAppointment matches fulfilled + noshow only', () => {
  assert.equal(isTerminalAppointment('fulfilled'), true);
  assert.equal(isTerminalAppointment('noshow'), true);
  assert.equal(isTerminalAppointment('booked'), false);
  assert.equal(isTerminalAppointment('arrived'), false);
  assert.equal(isTerminalAppointment('cancelled'), false);
});

test('evictForAppointment(fulfilled) clears the matching summary key', async () => {
  const cache = new MockSummaryCache();
  await cache.set(SITE, UID, PID, APPT, 'briefing prose', 60);
  const cleared = await evictForAppointment(cache, {
    site: SITE,
    userId: UID,
    appointment: buildAppointment('fulfilled'),
  });
  assert.equal(cleared, `summary:${SITE}:${UID}:${PID}:${APPT}`);
  assert.equal(await cache.get(SITE, UID, PID, APPT), null);
});

test('evictForAppointment(noshow) clears the matching summary key', async () => {
  const cache = new MockSummaryCache();
  await cache.set(SITE, UID, PID, APPT, 'briefing prose', 60);
  const cleared = await evictForAppointment(cache, {
    site: SITE,
    userId: UID,
    appointment: buildAppointment('noshow'),
  });
  assert.ok(cleared !== null);
  assert.equal(await cache.get(SITE, UID, PID, APPT), null);
});

test('evictForAppointment(booked) is a no-op', async () => {
  const cache = new MockSummaryCache();
  await cache.set(SITE, UID, PID, APPT, 'briefing prose', 60);
  const cleared = await evictForAppointment(cache, {
    site: SITE,
    userId: UID,
    appointment: buildAppointment('booked'),
  });
  assert.equal(cleared, null);
  assert.equal(await cache.get(SITE, UID, PID, APPT), 'briefing prose');
});

test('endOfShiftSweep evicts tracked entries not in active panel', async () => {
  const cache = new MockSummaryCache();
  const otherUid = userId('dr-other');
  const otherPid = patientId('patient-marcus-chen');
  const otherAppt = appointmentId('appt-stale');
  await cache.set(SITE, UID, PID, APPT, 'active prose', 60);
  await cache.set(SITE, otherUid, otherPid, otherAppt, 'stale prose', 60);

  const tracked = [
    { site: SITE, userId: UID, patientId: PID, appointmentId: APPT },
    { site: SITE, userId: otherUid, patientId: otherPid, appointmentId: otherAppt },
  ];
  const activePanel = [{ site: SITE, userId: UID, patientId: PID, appointmentId: APPT }];

  const result = await endOfShiftSweep(cache, { activePanel, tracked });
  assert.equal(result.evicted.length, 1);
  assert.equal(result.evicted[0], `summary:${SITE}:${otherUid}:${otherPid}:${otherAppt}`);
  assert.equal(await cache.get(SITE, UID, PID, APPT), 'active prose');
  assert.equal(await cache.get(SITE, otherUid, otherPid, otherAppt), null);
});

test('endOfShiftSweep with empty tracked is a no-op', async () => {
  const cache = new MockSummaryCache();
  const result = await endOfShiftSweep(cache, { activePanel: [], tracked: [] });
  assert.equal(result.evicted.length, 0);
});
