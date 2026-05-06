/**
 * Production deployment guard — refuseProdWithMocks().
 *
 * Pins the contract that AGENT_DEPLOYMENT=prod refuses to coexist with
 * any test-shaped env var that would route through a mock or stub.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { refuseProdWithMocks } from '../../../src/main.ts';

test('refuseProdWithMocks: AGENT_DEPLOYMENT unset → ok regardless of other env', () => {
  const r = refuseProdWithMocks({
    EXTRACT_PROVIDER: 'stub',
    REDIS_USE_MOCK: '1',
    EXTRACT_TEST_OVERRIDE: 'allow',
  });
  assert.equal(r.ok, true);
});

test('refuseProdWithMocks: AGENT_DEPLOYMENT=dev (any non-prod) → ok', () => {
  const r = refuseProdWithMocks({
    AGENT_DEPLOYMENT: 'dev',
    EXTRACT_PROVIDER: 'stub',
    REDIS_USE_MOCK: '1',
  });
  assert.equal(r.ok, true);
});

test('refuseProdWithMocks: AGENT_DEPLOYMENT=prod alone with no test env → ok', () => {
  const r = refuseProdWithMocks({ AGENT_DEPLOYMENT: 'prod' });
  assert.equal(r.ok, true);
});

test('refuseProdWithMocks: AGENT_DEPLOYMENT=prod + EXTRACT_PROVIDER=stub → refuse', () => {
  const r = refuseProdWithMocks({
    AGENT_DEPLOYMENT: 'prod',
    EXTRACT_PROVIDER: 'stub',
  });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /EXTRACT_PROVIDER=stub/);
  assert.match(r.reason ?? '', /Refusing to start/);
});

test('refuseProdWithMocks: AGENT_DEPLOYMENT=prod + REDIS_USE_MOCK=1 → refuse', () => {
  const r = refuseProdWithMocks({
    AGENT_DEPLOYMENT: 'prod',
    REDIS_USE_MOCK: '1',
  });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /REDIS_USE_MOCK=1/);
});

test('refuseProdWithMocks: REDIS_USE_MOCK=true is also rejected (boolean string)', () => {
  const r = refuseProdWithMocks({
    AGENT_DEPLOYMENT: 'prod',
    REDIS_USE_MOCK: 'true',
  });
  assert.equal(r.ok, false);
});

test('refuseProdWithMocks: AGENT_DEPLOYMENT=prod + EXTRACT_TEST_OVERRIDE=allow → refuse', () => {
  const r = refuseProdWithMocks({
    AGENT_DEPLOYMENT: 'prod',
    EXTRACT_TEST_OVERRIDE: 'allow',
  });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /EXTRACT_TEST_OVERRIDE=allow/);
});

test('refuseProdWithMocks: placeholder-for-tests in any var → refuse', () => {
  const r = refuseProdWithMocks({
    AGENT_DEPLOYMENT: 'prod',
    SOME_API_KEY: 'placeholder-for-tests',
  });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /SOME_API_KEY=placeholder-for-tests/);
});

test('refuseProdWithMocks: multiple violations are all enumerated', () => {
  const r = refuseProdWithMocks({
    AGENT_DEPLOYMENT: 'prod',
    EXTRACT_PROVIDER: 'stub',
    REDIS_USE_MOCK: '1',
    EXTRACT_TEST_OVERRIDE: 'allow',
  });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /EXTRACT_PROVIDER=stub/);
  assert.match(r.reason ?? '', /REDIS_USE_MOCK=1/);
  assert.match(r.reason ?? '', /EXTRACT_TEST_OVERRIDE=allow/);
});

test('refuseProdWithMocks: RAG_USE_MOCK=1 also rejected', () => {
  const r = refuseProdWithMocks({
    AGENT_DEPLOYMENT: 'prod',
    RAG_USE_MOCK: '1',
  });
  assert.equal(r.ok, false);
  assert.match(r.reason ?? '', /RAG_USE_MOCK=1/);
});

test('refuseProdWithMocks: defaults to process.env when no arg supplied', () => {
  // Smoke check that the default is wired. We don't mutate process.env
  // here — just confirm the call doesn't throw and returns a shape.
  const r = refuseProdWithMocks();
  assert.equal(typeof r.ok, 'boolean');
});
