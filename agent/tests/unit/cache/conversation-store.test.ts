/**
 * Unit tests for RedisConversationStore: put/get round-trip + sliding-window
 * TTL refresh on touch().
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  conversationKey,
  DEFAULT_CONVERSATION_TTL_SECONDS,
  RedisConversationStore,
} from '../../../src/cache/conversation-store.ts';
import { createInMemoryRedisClient } from '../../../src/cache/redis-client.ts';
import type { ConversationState } from '../../../src/types/conversation.ts';
import {
  appointmentId,
  conversationId,
  patientId,
  siteId,
  userId,
} from '../../../src/types/ids.ts';

const CID = conversationId('conv-1');

function makeState(overrides: Partial<ConversationState> = {}): ConversationState {
  const start = '2026-01-01T10:00:00Z';
  return {
    id: CID,
    patientId: patientId('p1'),
    userId: userId('u1'),
    appointmentId: appointmentId('a1'),
    siteId: siteId('s1'),
    messages: [],
    toolCalls: [],
    startedAt: start,
    lastActivityAt: start,
    ttlExpiresAt: '2026-01-01T10:30:00Z',
    ...overrides,
  };
}

test('default sliding-window TTL is 30 minutes (PRD §6 S4 #7)', () => {
  assert.equal(DEFAULT_CONVERSATION_TTL_SECONDS, 1800);
});

test('put then get round-trips the conversation state', async () => {
  const redis = createInMemoryRedisClient();
  try {
    const store = new RedisConversationStore(redis);
    const state = makeState();
    await store.put(state);
    const got = await store.get(CID);
    assert.deepEqual(got, state);
  } finally {
    await redis.quit();
  }
});

test('put applies the sliding-window TTL', async () => {
  const redis = createInMemoryRedisClient();
  try {
    const store = new RedisConversationStore(redis, { slidingWindowSeconds: 60 });
    await store.put(makeState());
    const ttl = await redis.ttl(conversationKey(CID));
    assert.ok(ttl > 0 && ttl <= 60);
  } finally {
    await redis.quit();
  }
});

test('touch refreshes lastActivityAt + ttlExpiresAt and resets TTL', async () => {
  const redis = createInMemoryRedisClient();
  try {
    const fakeNow = new Date('2026-01-01T11:00:00Z');
    const store = new RedisConversationStore(redis, {
      slidingWindowSeconds: 600,
      now: () => fakeNow,
    });
    await store.put(makeState());
    const beforeTtl = await redis.ttl(conversationKey(CID));
    assert.ok(beforeTtl > 0);

    await store.touch(CID);
    const refreshed = await store.get(CID);
    assert.ok(refreshed);
    assert.equal(refreshed.lastActivityAt, '2026-01-01T11:00:00.000Z');
    assert.equal(refreshed.ttlExpiresAt, '2026-01-01T11:10:00.000Z');
    const afterTtl = await redis.ttl(conversationKey(CID));
    assert.ok(afterTtl > 0 && afterTtl <= 600);
  } finally {
    await redis.quit();
  }
});

test('touch is a no-op when key has expired / never existed', async () => {
  const redis = createInMemoryRedisClient();
  try {
    const store = new RedisConversationStore(redis);
    await store.touch(CID);
    assert.equal(await store.get(CID), null);
  } finally {
    await redis.quit();
  }
});
