/**
 * Unit tests for RedisSummaryCache: exact key shape, TTL, plain-string
 * round-trip, invalidate.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  RedisSummaryCache,
  summaryCacheKey,
} from '../../../src/cache/summary-cache.ts';
import { createInMemoryRedisClient } from '../../../src/cache/redis-client.ts';
import {
  appointmentId,
  patientId,
  siteId,
  userId,
} from '../../../src/types/ids.ts';

const SITE = siteId('default');
const UID = userId('dr-chen');
const PID = patientId('patient-elena-rivera');
const APPT = appointmentId('appt-42');

test('summaryCacheKey produces exact summary:{site}:{userId}:{patientId}:{apptId}', () => {
  assert.equal(
    summaryCacheKey(siteId('demo'), userId('u1'), patientId('p1'), appointmentId('a1')),
    'summary:demo:u1:p1:a1',
  );
});

test('round-trip stores plain prose with TTL', async () => {
  const redis = createInMemoryRedisClient();
  try {
    const cache = new RedisSummaryCache(redis);
    await cache.set(SITE, UID, PID, APPT, 'Briefing prose...', 1800);
    const ttl = await redis.ttl(summaryCacheKey(SITE, UID, PID, APPT));
    assert.ok(ttl > 0 && ttl <= 1800);
    assert.equal(await cache.get(SITE, UID, PID, APPT), 'Briefing prose...');
  } finally {
    await redis.quit();
  }
});

test('summary value stored as raw string (no JSON wrapping)', async () => {
  const redis = createInMemoryRedisClient();
  try {
    const cache = new RedisSummaryCache(redis);
    const prose = 'plain prose, no JSON quotes';
    await cache.set(SITE, UID, PID, APPT, prose, 60);
    const raw = await redis.get(summaryCacheKey(SITE, UID, PID, APPT));
    assert.equal(raw, prose);
  } finally {
    await redis.quit();
  }
});

test('get returns null on miss', async () => {
  const redis = createInMemoryRedisClient();
  try {
    const cache = new RedisSummaryCache(redis);
    assert.equal(await cache.get(SITE, UID, PID, APPT), null);
  } finally {
    await redis.quit();
  }
});

test('invalidate deletes the entry', async () => {
  const redis = createInMemoryRedisClient();
  try {
    const cache = new RedisSummaryCache(redis);
    await cache.set(SITE, UID, PID, APPT, 'x', 60);
    await cache.invalidate(SITE, UID, PID, APPT);
    assert.equal(await cache.get(SITE, UID, PID, APPT), null);
  } finally {
    await redis.quit();
  }
});
