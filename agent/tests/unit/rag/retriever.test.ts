/**
 * Wave 2 Track B — hybrid retriever + retrieve_evidence tool tests.
 *
 * Inner test — no real Voyage / Cohere / Postgres calls.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildRetriever, IdentityReranker } from '../../../src/rag/retriever.ts';
import { buildRetrieveEvidence } from '../../../src/tools/retrieve-evidence.ts';
import { StubEmbedder } from '../../../src/rag/embedder.ts';
import { MemoryChunkStore } from '../../../src/rag/store.ts';
import type { CorpusMetadata, EmbeddedChunk } from '../../../src/rag/types.ts';
import type { ToolContext } from '../../../src/types/tools.ts';

const meta: CorpusMetadata = {
    guideline_id: 'ada-2026',
    version: '2026',
    section: 'Glycemic Targets',
    url: 'https://example.org',
    license: 'paraphrase_cited',
};

async function seed(store: MemoryChunkStore, embedder: StubEmbedder, texts: ReadonlyArray<string>) {
    const vecs = await embedder.embed(texts);
    const chunks: EmbeddedChunk[] = texts.map((t, i) => ({
        chunk_id: `${meta.guideline_id}:s:${i}`,
        guideline_id: meta.guideline_id,
        section: meta.section,
        text: t,
        token_count: t.split(/\s+/).length,
        metadata: meta,
        embedding: vecs[i] ?? [],
    }));
    await store.upsert(chunks);
}

test('retriever: returns top-k with citations populated', async () => {
    const embedder = new StubEmbedder(32);
    const store = new MemoryChunkStore();
    await seed(store, embedder, [
        'A1c goal in non-pregnant adults is generally below 7 percent.',
        'BP target for most adults is below 130 over 80.',
        'Statin initiation thresholds depend on 10-year ASCVD risk.',
    ]);
    const retriever = buildRetriever({ embedder, store, reranker: new IdentityReranker(), defaultK: 2 });
    const { chunks } = await retriever.retrieve({ query: 'A1c goal' });
    assert.equal(chunks.length, 2);
    assert.match(chunks[0]?.text ?? '', /A1c goal/);
    assert.equal(chunks[0]?.citation.source_type, 'guideline');
    assert.equal(chunks[0]?.citation.field_or_chunk_id, chunks[0]?.chunk_id);
});

test('retriever: empty store -> empty result', async () => {
    const retriever = buildRetriever({
        embedder: new StubEmbedder(32),
        store: new MemoryChunkStore(),
        reranker: new IdentityReranker(),
    });
    const { chunks } = await retriever.retrieve({ query: 'whatever' });
    assert.equal(chunks.length, 0);
});

test('retrieve_evidence tool: returns citations with license metadata flowing through', async () => {
    const embedder = new StubEmbedder(32);
    const store = new MemoryChunkStore();
    await seed(store, embedder, ['A1c goal in non-pregnant adults is generally below 7 percent.']);
    const retriever = buildRetriever({ embedder, store, reranker: new IdentityReranker() });
    const tool = buildRetrieveEvidence({ retriever });
    const r = await tool.execute(
        { query: 'A1c goal', k: 1 },
        { } as unknown as ToolContext,
    );
    assert.equal(r.status, 'ok');
    assert.equal(r.citations?.length, 1);
    assert.equal(r.citations?.[0]?.source_type, 'guideline');
    assert.equal((r.data as { chunks: unknown[] }).chunks.length, 1);
});

test('retrieve_evidence tool: invalid_input on missing query', async () => {
    const retriever = buildRetriever({
        embedder: new StubEmbedder(32),
        store: new MemoryChunkStore(),
        reranker: new IdentityReranker(),
    });
    const tool = buildRetrieveEvidence({ retriever });
    const r = await tool.execute({ k: 5 }, { } as unknown as ToolContext);
    assert.equal(r.status, 'error');
    assert.equal(r.error, 'invalid_input');
});

test('retrieve_evidence tool: enforces k upper bound at validation layer', async () => {
    const retriever = buildRetriever({
        embedder: new StubEmbedder(32),
        store: new MemoryChunkStore(),
        reranker: new IdentityReranker(),
    });
    const tool = buildRetrieveEvidence({ retriever });
    const r = await tool.execute({ query: 'x', k: 99 }, { } as unknown as ToolContext);
    assert.equal(r.status, 'error');
    assert.equal(r.error, 'invalid_input');
});
