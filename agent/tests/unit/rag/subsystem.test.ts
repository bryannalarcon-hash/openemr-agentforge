/**
 * RAG subsystem unit tests.
 *
 * Covers:
 *   - DISABLED path when VOYAGE_API_KEY / RAG_PG_URL are missing
 *   - indexCorpusIfEmpty idempotence (count > 0 → skip)
 *   - indexCorpusIfEmpty fresh path (count = 0 → embed + upsert)
 *   - tracer instrumentation: rag.search wraps rag.embed + rag.rerank
 *     and the generations record under the search span
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { StubEmbedder } from '../../../src/rag/embedder.ts';
import { IdentityReranker } from '../../../src/rag/retriever.ts';
import { MemoryChunkStore } from '../../../src/rag/store.ts';
import { buildRagSubsystem } from '../../../src/rag/subsystem.ts';
import type { GenerationArgs, LlmTracer, Span } from '../../../src/types/observability.ts';

interface RecordedEvent {
    readonly kind: 'span-open' | 'span-close' | 'gen';
    readonly name: string;
    readonly parent: string | null;
}

/**
 * Capturing tracer that emulates the production AsyncLocalStorage parent
 * tracking using a manual stack — sufficient for synchronous assertion.
 * Records every span/generation in call order with the parent name at
 * record time so the test can assert nesting without poking at AsyncLocalStorage.
 */
class StackTracer implements LlmTracer {
    public readonly events: RecordedEvent[] = [];
    private readonly stack: string[] = [];

    private currentParent(): string | null {
        return this.stack[this.stack.length - 1] ?? null;
    }

    startSpan(name: string): Span {
        this.events.push({ kind: 'span-open', name, parent: this.currentParent() });
        this.stack.push(name);
        const closeSelf = (): void => {
            const idx = this.stack.lastIndexOf(name);
            if (idx >= 0) this.stack.splice(idx, 1);
            this.events.push({ kind: 'span-close', name, parent: this.currentParent() });
        };
        return {
            setAttribute() {},
            setStatus() {},
            startChild: (childName) => this.startSpan(childName),
            end: closeSelf,
        };
    }

    async trace<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T> {
        return this.span(name, fn);
    }

    async span<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T> {
        const span = this.startSpan(name);
        try {
            return await fn(span);
        } finally {
            span.end();
        }
    }

    recordGeneration(args: GenerationArgs): void {
        this.events.push({ kind: 'gen', name: args.name ?? 'gen', parent: this.currentParent() });
    }

    async generationFrame<T>(args: GenerationArgs, fn: () => Promise<T>): Promise<T> {
        const name = args.name ?? 'gen';
        this.events.push({ kind: 'gen', name, parent: this.currentParent() });
        // Push so nested spans/gens nest inside this generation (matches
        // production tracer's pushing of the LangfuseGeneration onto
        // currentSpanStorage).
        this.stack.push(name);
        try {
            return await fn();
        } finally {
            const idx = this.stack.lastIndexOf(name);
            if (idx >= 0) this.stack.splice(idx, 1);
        }
    }

    currentTraceId(): string | undefined {
        return undefined;
    }

    async score(): Promise<void> {}
}

test('rag.subsystem: DISABLED when voyageApiKey missing', async () => {
    const tracer = new StackTracer();
    const sub = buildRagSubsystem({
        voyageApiKey: undefined,
        cohereApiKey: undefined,
        pgUrl: 'postgres://placeholder',
        indexVersion: 'v1',
        tracer,
    });
    assert.equal(sub.enabled, false);
    assert.equal(sub.retriever, null);
    const r = await sub.indexCorpusIfEmpty();
    assert.deepEqual(r, { alreadyIndexed: true, chunks: 0 });
});

test('rag.subsystem: DISABLED when pgUrl missing (and no override)', async () => {
    const tracer = new StackTracer();
    const sub = buildRagSubsystem({
        voyageApiKey: 'k',
        cohereApiKey: undefined,
        pgUrl: undefined,
        indexVersion: 'v1',
        tracer,
    });
    assert.equal(sub.enabled, false);
});

test('rag.subsystem: indexCorpusIfEmpty is idempotent (count>0 short-circuits)', async () => {
    const tracer = new StackTracer();
    const store = new MemoryChunkStore();
    const embedder = new StubEmbedder(32);

    // Pre-seed the store so count > 0.
    await store.upsert([
        {
            chunk_id: 'pre:0',
            guideline_id: 'pre',
            section: 'preamble',
            text: 'pre-existing chunk',
            token_count: 4,
            metadata: {
                guideline_id: 'pre',
                version: 'v1',
                section: 'preamble',
                url: 'https://example.com',
                license: 'verbatim_pd',
            },
            embedding: (await embedder.embed(['pre-existing chunk']))[0]!,
        },
    ]);

    const sub = buildRagSubsystem({
        voyageApiKey: 'k',
        cohereApiKey: undefined,
        pgUrl: 'postgres://placeholder',
        indexVersion: 'v1',
        tracer,
        embedderOverride: embedder,
        storeOverride: store,
    });
    const r = await sub.indexCorpusIfEmpty();
    assert.equal(r.alreadyIndexed, true);
    assert.equal(r.chunks, 1);
});

test('rag.subsystem: indexCorpusIfEmpty embeds + upserts on empty store', async () => {
    const tracer = new StackTracer();
    const store = new MemoryChunkStore();
    const sub = buildRagSubsystem({
        voyageApiKey: 'k',
        cohereApiKey: undefined,
        pgUrl: 'postgres://placeholder',
        indexVersion: 'v1',
        tracer,
        embedderOverride: new StubEmbedder(32),
        storeOverride: store,
        // Default corpus dir = agent/rag/corpus, which has 9 markdown files.
    });
    const r = await sub.indexCorpusIfEmpty();
    assert.equal(r.alreadyIndexed, false);
    assert.ok(r.chunks > 0, `expected chunks > 0, got ${r.chunks}`);
    // Second call is a no-op.
    const r2 = await sub.indexCorpusIfEmpty();
    assert.equal(r2.alreadyIndexed, true);
    assert.equal(r2.chunks, r.chunks);
});

test('rag.subsystem: tracer shape — rag.search wraps rag.embed + rag.rerank', async () => {
    const tracer = new StackTracer();
    const store = new MemoryChunkStore();
    const embedder = new StubEmbedder(32);

    // Seed a couple of chunks so hybridSearch has something to return.
    const meta = {
        guideline_id: 'g1',
        version: 'v1',
        section: 'A1c Goals',
        url: 'https://example.com',
        license: 'verbatim_pd' as const,
    };
    const seedTexts = [
        'A1c goal for non-pregnant adults is generally below 7 percent.',
        'Loose A1c targets up to 8 percent are appropriate for frail elderly.',
    ];
    const seedVecs = await embedder.embed(seedTexts);
    await store.upsert(
        seedTexts.map((t, i) => ({
            chunk_id: `g1:a1c:${i}`,
            guideline_id: 'g1',
            section: 'A1c Goals',
            text: t,
            token_count: t.split(/\s+/).length,
            metadata: meta,
            embedding: seedVecs[i] ?? [],
        })),
    );

    const sub = buildRagSubsystem({
        voyageApiKey: 'k',
        cohereApiKey: undefined,
        pgUrl: 'postgres://placeholder',
        indexVersion: 'v1',
        tracer,
        embedderOverride: embedder,
        storeOverride: store,
        rerankerOverride: new IdentityReranker(),
    });
    assert.ok(sub.retriever, 'retriever should be wired');

    tracer.events.length = 0; // reset
    const out = await sub.retriever!.retrieve({ query: 'A1c goal', k: 2 });
    assert.ok(out.chunks.length > 0);

    // Expected order: rag.search opens; rag.embed records under rag.search;
    // rag.rerank records under rag.search; rag.search closes.
    const search = tracer.events.find((e) => e.kind === 'span-open' && e.name === 'rag.search');
    assert.ok(search, `rag.search span not found in events: ${JSON.stringify(tracer.events)}`);

    const embed = tracer.events.find((e) => e.kind === 'gen' && e.name === 'rag.embed');
    const rerank = tracer.events.find((e) => e.kind === 'gen' && e.name === 'rag.rerank');
    assert.ok(embed, 'rag.embed generation not recorded');
    assert.ok(rerank, 'rag.rerank generation not recorded');
    assert.equal(embed.parent, 'rag.search', 'rag.embed must nest under rag.search');
    assert.equal(rerank.parent, 'rag.search', 'rag.rerank must nest under rag.search');

    // And the search span closes after the generations.
    const closeIdx = tracer.events.findIndex(
        (e) => e.kind === 'span-close' && e.name === 'rag.search',
    );
    const embedIdx = tracer.events.findIndex((e) => e.kind === 'gen' && e.name === 'rag.embed');
    const rerankIdx = tracer.events.findIndex((e) => e.kind === 'gen' && e.name === 'rag.rerank');
    assert.ok(embedIdx < closeIdx, 'rag.embed must record before rag.search closes');
    assert.ok(rerankIdx < closeIdx, 'rag.rerank must record before rag.search closes');
});
