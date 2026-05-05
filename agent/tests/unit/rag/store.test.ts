/**
 * Wave 1 Track B: MemoryChunkStore tests + StubEmbedder integration.
 *
 * Real pgvector path is exercised in middle (smoke) tests.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { MemoryChunkStore } from '../../../src/rag/store.ts';
import { StubEmbedder } from '../../../src/rag/embedder.ts';
import type { CorpusMetadata, EmbeddedChunk } from '../../../src/rag/types.ts';

const meta: CorpusMetadata = {
    guideline_id: 'test-1',
    version: '1.0',
    section: 'A',
    url: 'https://example.org',
    license: 'verbatim_pd',
};

async function embedded(text: string, idx: number, embedder: StubEmbedder): Promise<EmbeddedChunk> {
    const [vec] = await embedder.embed([text]);
    return {
        chunk_id: `${meta.guideline_id}:a:${idx}`,
        guideline_id: meta.guideline_id,
        section: meta.section,
        text,
        token_count: text.split(/\s+/).length,
        metadata: meta,
        embedding: vec ?? [],
    };
}

test('MemoryChunkStore: upsert insert vs update accounting', async () => {
    const store = new MemoryChunkStore();
    const e = new StubEmbedder(16);
    const c1 = await embedded('alpha beta', 0, e);
    const c2 = await embedded('gamma delta', 1, e);

    let r = await store.upsert([c1, c2]);
    assert.equal(r.inserted, 2);
    assert.equal(r.updated, 0);
    assert.equal(await store.count(), 2);

    r = await store.upsert([c1]);
    assert.equal(r.inserted, 0);
    assert.equal(r.updated, 1);
    assert.equal(await store.count(), 2);
});

test('MemoryChunkStore: deleteByGuideline removes all matching', async () => {
    const store = new MemoryChunkStore();
    const e = new StubEmbedder(16);
    const a = await embedded('alpha', 0, e);
    const b = await embedded('beta', 1, e);
    const cMeta = { ...meta, guideline_id: 'test-2' };
    const c = {
        ...(await embedded('gamma', 0, e)),
        chunk_id: 'test-2:a:0',
        guideline_id: 'test-2',
        metadata: cMeta,
    };

    await store.upsert([a, b, c]);
    assert.equal(await store.count(), 3);
    const removed = await store.deleteByGuideline('test-1');
    assert.equal(removed, 2);
    assert.equal(await store.count(), 1);
});

test('MemoryChunkStore: hybridSearch ranks substring + cosine matches', async () => {
    const store = new MemoryChunkStore();
    const e = new StubEmbedder(32);
    const docs = [
        'A1c goal in non-pregnant adults is generally below 7 percent.',
        'BP target for most adults is below 130 over 80.',
        'Statin initiation thresholds depend on 10-year ASCVD risk.',
    ];
    const chunks = await Promise.all(docs.map((t, i) => embedded(t, i, e)));
    await store.upsert(chunks);
    const [qvec] = await e.embed(['A1c goal in non-pregnant adults']);
    const results = await store.hybridSearch({
        query: 'A1c goal',
        queryEmbedding: qvec ?? [],
        limit: 3,
    });
    assert.equal(results.length, 3);
    assert.match(results[0]?.text ?? '', /A1c goal/);
});
