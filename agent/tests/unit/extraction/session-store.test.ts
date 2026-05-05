/**
 * Wave 1 Track A: ExtractionSessionStore round-trip + clearConversation tests.
 *
 * Uses ioredis-mock so the test stays hermetic.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import RedisMock from 'ioredis-mock';
import type { Redis as IORedisInstance } from 'ioredis';

import { buildExtractionSessionStore } from '../../../src/extraction/session-store.ts';
import type { ExtractionResult } from '../../../src/extraction/types.ts';

function fakeRedis(): IORedisInstance {
    // ioredis-mock has the full ioredis surface for our purposes.
    return new RedisMock() as unknown as IORedisInstance;
}

const sample: ExtractionResult = {
    docType: 'lab_pdf',
    documentId: 'DocumentReference/abc-123',
    data: { schema_version: 'lab_pdf.v1', fields: [], validation_errors: [] },
    humanReviewed: true,
    tier: 'session',
};

test('put + get: round-trips an ExtractionResult', async () => {
    const store = buildExtractionSessionStore({ redis: fakeRedis(), ttlSec: 60 });
    await store.put({ conversationId: 'conv-1', documentId: sample.documentId, result: sample });
    const got = await store.get({ conversationId: 'conv-1', documentId: sample.documentId });
    assert.deepEqual(got, sample);
});

test('get: returns null on miss', async () => {
    const store = buildExtractionSessionStore({ redis: fakeRedis(), ttlSec: 60 });
    const got = await store.get({ conversationId: 'conv-x', documentId: 'doc-x' });
    assert.equal(got, null);
});

test('clearConversation: drops only the matching conversation\'s keys', async () => {
    const r = fakeRedis();
    const store = buildExtractionSessionStore({ redis: r, ttlSec: 60 });
    await store.put({ conversationId: 'conv-A', documentId: 'd1', result: sample });
    await store.put({ conversationId: 'conv-A', documentId: 'd2', result: sample });
    await store.put({ conversationId: 'conv-B', documentId: 'd1', result: sample });

    await store.clearConversation({ conversationId: 'conv-A' });

    assert.equal(await store.get({ conversationId: 'conv-A', documentId: 'd1' }), null);
    assert.equal(await store.get({ conversationId: 'conv-A', documentId: 'd2' }), null);
    assert.deepEqual(await store.get({ conversationId: 'conv-B', documentId: 'd1' }), sample);
});

test('get: returns null when persisted JSON is corrupted', async () => {
    const r = fakeRedis();
    await r.set('extraction:conv:conv-Z:doc-1', '{not valid json');
    const store = buildExtractionSessionStore({ redis: r, ttlSec: 60 });
    const got = await store.get({ conversationId: 'conv-Z', documentId: 'doc-1' });
    assert.equal(got, null);
});
