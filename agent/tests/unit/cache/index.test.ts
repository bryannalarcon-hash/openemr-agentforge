/**
 * Smoke test for the buildCacheLayer factory.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildCacheLayer } from '../../../src/cache/index.ts';
import { MockFhirClient } from '../../../src/fixtures/mocks/mock-fhir-client.ts';

test('buildCacheLayer wires every component when given an in-memory Redis', async () => {
  const layer = buildCacheLayer({
    useInMemoryRedis: true,
    fhir: new MockFhirClient(),
    acl: {
      resolver: async () => ({ outcome: 'allowed', status: 200 }),
    },
  });
  assert.ok(layer.bundleCache);
  assert.ok(layer.summaryCache);
  assert.ok(layer.conversationStore);
  assert.ok(layer.acl);
  assert.ok(layer.audit);
  assert.ok(layer.patientContextLoader);
  await layer.redis.quit();
});

test('buildCacheLayer accepts a pre-built Redis instance', async () => {
  // Caller passes a redis stub; factory should not create another.
  const stubRedis = {
    quit: async () => 'OK' as const,
  } as unknown as Parameters<typeof buildCacheLayer>[0]['redis'];
  const layer = buildCacheLayer({
    redis: stubRedis,
    fhir: new MockFhirClient(),
    acl: { resolver: async () => ({ outcome: 'allowed', status: 200 }) },
  });
  assert.equal(layer.redis, stubRedis);
});
