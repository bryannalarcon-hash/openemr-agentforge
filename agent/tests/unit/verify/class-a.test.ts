/**
 * Class-A: re-fetch + named-field comparison.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { MockFhirClient } from '../../../src/fixtures/mocks/mock-fhir-client.ts';
import type { Citation } from '../../../src/types/citations.ts';
import {
  compareValues,
  extractExpectedValue,
  readPath,
  verifyClassA,
} from '../../../src/verify/class-a.ts';

test('readPath: walks dotted segments and array indices', () => {
  const r = {
    a: { b: [{ c: 42 }, { c: 17 }] },
    s: 'hi',
  };
  assert.equal(readPath(r, 'a.b.0.c'), 42);
  assert.equal(readPath(r, 'a.b.1.c'), 17);
  assert.equal(readPath(r, 's'), 'hi');
  assert.equal(readPath(r, 'a.missing'), undefined);
  assert.equal(readPath(r, ''), undefined);
});

test('compareValues: numeric tolerance, normalized strings, cross-type', () => {
  assert.equal(compareValues(7.4, '7.4'), true);
  assert.equal(compareValues(7.4, 7.4 + 1e-10), true);
  assert.equal(compareValues(7.4, 7.5), false);
  assert.equal(compareValues('  Active ', 'active'), true);
  assert.equal(compareValues('Hello\nWorld', 'hello world'), true);
  assert.equal(compareValues(null, 'x'), false);
});

test('extractExpectedValue: trailing = / : / bare', () => {
  assert.equal(extractExpectedValue('valueQuantity.value = 7.4'), '7.4');
  assert.equal(extractExpectedValue('status: active'), 'active');
  assert.equal(extractExpectedValue('Dr. Anand'), 'Dr. Anand');
});

test('verifyClassA: passes when re-fetched field matches the claim', async () => {
  const fhir = new MockFhirClient();
  const citation: Citation = {
    resourceType: 'Observation',
    resourceId: 'obs-elena-a1c-2025-03',
    claim: 'valueQuantity.value = 7.1',
    field: 'valueQuantity.value',
  };
  const v = await verifyClassA({ citation, fhir, userToken: 'user-token' });
  assert.equal(v.pass, true);
  assert.equal(v.class, 'class-a-direct');
  assert.deepEqual(fhir.calls.at(-1)?.args, ['Observation', 'obs-elena-a1c-2025-03', 'user-token']);
});

test('verifyClassA: fails on field mismatch and reports actual vs expected', async () => {
  const fhir = new MockFhirClient();
  const citation: Citation = {
    resourceType: 'Observation',
    resourceId: 'obs-elena-a1c-2025-03',
    claim: 'valueQuantity.value = 9.9',
    field: 'valueQuantity.value',
  };
  const v = await verifyClassA({ citation, fhir, userToken: 'user-token' });
  assert.equal(v.pass, false);
  assert.equal(v.reason, 'field_mismatch');
  const ev = v.evidence as { actual: unknown; expected: unknown };
  assert.equal(ev.actual, 7.1);
  assert.equal(ev.expected, '9.9');
});

test('verifyClassA: missing field is treated as failure', async () => {
  const fhir = new MockFhirClient();
  const citation: Citation = {
    resourceType: 'Observation',
    resourceId: 'obs-elena-a1c-2025-03',
    claim: 'no field requested',
  };
  const v = await verifyClassA({ citation, fhir, userToken: 'user-token' });
  assert.equal(v.pass, false);
  assert.match(v.reason ?? '', /requires citation\.field/);
});

test('verifyClassA: fetch error reported as fetch_failed', async () => {
  const fhir = new MockFhirClient({ failureMode: 'network' });
  const citation: Citation = {
    resourceType: 'Observation',
    resourceId: 'obs-elena-a1c-2025-03',
    claim: 'valueQuantity.value = 7.1',
    field: 'valueQuantity.value',
  };
  const v = await verifyClassA({ citation, fhir, userToken: 'tok' });
  assert.equal(v.pass, false);
  assert.equal(v.reason, 'fetch_failed');
});
