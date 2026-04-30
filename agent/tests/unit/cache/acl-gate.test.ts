/**
 * Unit tests for FhirAclGate. Uses an in-memory resolver substitute so
 * the network stays out of the loop.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  FhirAclGate,
  httpAclResolver,
  type AclResolver,
} from '../../../src/cache/acl-gate.ts';
import { patientId } from '../../../src/types/ids.ts';

const PID_ALLOW = patientId('patient-allowed');
const PID_DENY = patientId('patient-denied');

test('canView returns true for resolver outcome=allowed', async () => {
  const resolver: AclResolver = async () => ({ outcome: 'allowed', status: 200 });
  const gate = new FhirAclGate({ resolver });
  assert.equal(await gate.canView('user-token', PID_ALLOW), true);
});

test('canView returns false for resolver outcome=denied', async () => {
  const resolver: AclResolver = async () => ({ outcome: 'denied', status: 403 });
  const gate = new FhirAclGate({ resolver });
  assert.equal(await gate.canView('user-token', PID_DENY), false);
});

test('canView fails closed (returns false) on resolver outcome=error', async () => {
  const resolver: AclResolver = async () => ({ outcome: 'error', status: 500 });
  const gate = new FhirAclGate({ resolver });
  assert.equal(await gate.canView('user-token', PID_ALLOW), false);
});

test('canView passes the user token through to the resolver', async () => {
  const seen: string[] = [];
  const resolver: AclResolver = async (token) => {
    seen.push(token);
    return { outcome: 'allowed', status: 200 };
  };
  const gate = new FhirAclGate({ resolver });
  await gate.canView('USER-XYZ', PID_ALLOW);
  assert.deepEqual(seen, ['USER-XYZ']);
});

test('constructor throws when neither resolver nor fhirBase given', () => {
  const previous = process.env['ACL_FHIR_BASE'];
  delete process.env['ACL_FHIR_BASE'];
  try {
    assert.throws(() => new FhirAclGate({}));
  } finally {
    if (previous !== undefined) process.env['ACL_FHIR_BASE'] = previous;
  }
});

test('httpAclResolver maps a 200 to allowed', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(null, { status: 200 })) as typeof fetch;
  try {
    const resolver = httpAclResolver('https://example.org/fhir');
    const result = await resolver('tok', PID_ALLOW);
    assert.equal(result.outcome, 'allowed');
    assert.equal(result.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('httpAclResolver maps 401/403/404 to denied', async () => {
  const originalFetch = globalThis.fetch;
  for (const status of [401, 403, 404]) {
    globalThis.fetch = (async () =>
      new Response(null, { status })) as typeof fetch;
    const resolver = httpAclResolver('https://example.org/fhir');
    const result = await resolver('tok', PID_DENY);
    assert.equal(result.outcome, 'denied', `status ${status} should be denied`);
    assert.equal(result.status, status);
  }
  globalThis.fetch = originalFetch;
});

test('httpAclResolver treats network exceptions as error', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  try {
    const resolver = httpAclResolver('https://example.org/fhir');
    const result = await resolver('tok', PID_DENY);
    assert.equal(result.outcome, 'error');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
