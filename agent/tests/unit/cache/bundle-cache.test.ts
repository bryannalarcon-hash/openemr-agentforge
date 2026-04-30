/**
 * Unit tests for RedisBundleCache: key shape, SETEX TTL, single-flight
 * collapsing, JSON round-trip, and invalidate.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  bundleCacheKey,
  DEFAULT_BUNDLE_TTL_SECONDS,
  RedisBundleCache,
} from '../../../src/cache/bundle-cache.ts';
import { createInMemoryRedisClient } from '../../../src/cache/redis-client.ts';
import { MockFhirClient } from '../../../src/fixtures/mocks/mock-fhir-client.ts';
import { projectBundle } from '../../../src/fixtures/mocks/mock-patient-context-loader.ts';
import { patientId, siteId } from '../../../src/types/ids.ts';

const SITE = siteId('default');
const PID = patientId('patient-elena-rivera');

function freshLoader(): {
  fhir: MockFhirClient;
  fetcher: () => Promise<ReturnType<typeof projectBundle>>;
} {
  const fhir = new MockFhirClient();
  const fetcher = async (): Promise<ReturnType<typeof projectBundle>> => {
    const raw = await fhir.fetchSummaryBundle(PID, 'user-token');
    return projectBundle(raw, SITE);
  };
  return { fhir, fetcher };
}

test('bundleCacheKey produces exact bundle:{site}:{patientId}', () => {
  assert.equal(bundleCacheKey(siteId('demo'), patientId('p-7')), 'bundle:demo:p-7');
});

test('set writes JSON with the expected TTL via SETEX', async () => {
  const redis = createInMemoryRedisClient();
  try {
    const cache = new RedisBundleCache(redis);
    const { fetcher } = freshLoader();
    const bundle = await fetcher();
    await cache.set(SITE, PID, bundle, 120);
    const ttl = await redis.ttl(bundleCacheKey(SITE, PID));
    assert.ok(ttl > 0 && ttl <= 120);
    const raw = await redis.get(bundleCacheKey(SITE, PID));
    assert.ok(raw && JSON.parse(raw).patient);
  } finally {
    await redis.quit();
  }
});

test('default TTL constant is 600 (PRD §6 S4 #6)', () => {
  assert.equal(DEFAULT_BUNDLE_TTL_SECONDS, 600);
});

test('get returns null when key missing', async () => {
  const redis = createInMemoryRedisClient();
  try {
    const cache = new RedisBundleCache(redis);
    assert.equal(await cache.get(SITE, PID), null);
  } finally {
    await redis.quit();
  }
});

test('get returns the same bundle that set wrote', async () => {
  const redis = createInMemoryRedisClient();
  try {
    const cache = new RedisBundleCache(redis);
    const { fetcher } = freshLoader();
    const bundle = await fetcher();
    await cache.set(SITE, PID, bundle, 600);
    const got = await cache.get(SITE, PID);
    assert.deepEqual(got, bundle);
  } finally {
    await redis.quit();
  }
});

test('invalidate deletes the key', async () => {
  const redis = createInMemoryRedisClient();
  try {
    const cache = new RedisBundleCache(redis);
    const { fetcher } = freshLoader();
    await cache.set(SITE, PID, await fetcher(), 600);
    await cache.invalidate(SITE, PID);
    assert.equal(await cache.get(SITE, PID), null);
  } finally {
    await redis.quit();
  }
});

test('getOrLoad collapses 10 concurrent miss-loads into 1 fetch', async () => {
  const redis = createInMemoryRedisClient();
  try {
    const cache = new RedisBundleCache(redis);
    const { fhir, fetcher } = freshLoader();
    const slowFetch = async (): Promise<ReturnType<typeof projectBundle>> => {
      await new Promise((r) => setTimeout(r, 25));
      return fetcher();
    };
    const results = await Promise.all(
      Array.from({ length: 10 }, () => cache.getOrLoad(SITE, PID, slowFetch, 600)),
    );
    // Single underlying fhir.fetchSummaryBundle call.
    assert.equal(fhir.calls.length, 1);
    // All 10 results are the same object shape.
    for (const r of results) assert.equal(r.patient.id, PID);
  } finally {
    await redis.quit();
  }
});

test('getOrLoad returns cache hit without invoking fetch', async () => {
  const redis = createInMemoryRedisClient();
  try {
    const cache = new RedisBundleCache(redis);
    const { fhir, fetcher } = freshLoader();
    await cache.set(SITE, PID, await fetcher(), 600);
    const fetchSpy = async (): Promise<ReturnType<typeof projectBundle>> => {
      throw new Error('should not be called on hit');
    };
    void fetchSpy;
    fhir.calls.length = 0;
    const hit = await cache.getOrLoad(SITE, PID, fetchSpy, 600);
    assert.equal(hit.patient.id, PID);
    assert.equal(fhir.calls.length, 0);
  } finally {
    await redis.quit();
  }
});

test('getOrLoad clears in-flight slot after fetch failure (next call retries)', async () => {
  const redis = createInMemoryRedisClient();
  try {
    const cache = new RedisBundleCache(redis);
    const { fetcher } = freshLoader();
    let attempts = 0;
    const flaky = async (): Promise<ReturnType<typeof projectBundle>> => {
      attempts += 1;
      if (attempts === 1) throw new Error('boom');
      return fetcher();
    };
    await assert.rejects(cache.getOrLoad(SITE, PID, flaky, 600));
    const ok = await cache.getOrLoad(SITE, PID, flaky, 600);
    assert.equal(ok.patient.id, PID);
    assert.equal(attempts, 2);
  } finally {
    await redis.quit();
  }
});
