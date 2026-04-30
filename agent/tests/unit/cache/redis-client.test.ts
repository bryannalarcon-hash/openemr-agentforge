/**
 * Unit tests for the Redis client factory.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { createInMemoryRedisClient, createRedisClient } from '../../../src/cache/redis-client.ts';

test('createInMemoryRedisClient returns a working ioredis-mock instance', async () => {
  const redis = createInMemoryRedisClient();
  await redis.set('hello', 'world');
  const got = await redis.get('hello');
  assert.equal(got, 'world');
  await redis.quit();
});

test('createRedisClient honours the mock option and supports SETEX semantics', async () => {
  const redis = createRedisClient({ mock: true });
  await redis.setex('ephemeral', 60, 'value');
  const ttl = await redis.ttl('ephemeral');
  assert.ok(ttl > 0 && ttl <= 60, `expected TTL in (0, 60], got ${ttl}`);
  await redis.quit();
});

test('createRedisClient with REDIS_USE_MOCK=1 picks mock when option omitted', async () => {
  const original = process.env['REDIS_USE_MOCK'];
  process.env['REDIS_USE_MOCK'] = '1';
  try {
    const redis = createRedisClient();
    await redis.set('k', 'v');
    assert.equal(await redis.get('k'), 'v');
    await redis.quit();
  } finally {
    if (original === undefined) delete process.env['REDIS_USE_MOCK'];
    else process.env['REDIS_USE_MOCK'] = original;
  }
});
