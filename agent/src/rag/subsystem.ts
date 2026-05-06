/**
 * RAG subsystem composition root.
 *
 * Wires VoyageEmbedder + PgChunkStore + CohereReranker (or IdentityReranker
 * fallback) into a single tracer-instrumented Retriever, exposes a
 * boot-time `indexCorpusIfEmpty()` for the on-demand corpus indexer, and
 * a `close()` for graceful shutdown.
 *
 * Tracer shape (when retrieve() is invoked inside a parent span):
 *
 *   parent
 *     └── rag.search                       (tracer.span)
 *           ├── rag.embed                  (tracer.generationFrame, leaf)
 *           └── rag.rerank                 (tracer.generationFrame, leaf)
 *
 * Both rag.embed and rag.rerank become children of rag.search via the
 * tracer's AsyncLocalStorage parent-tracking — see observability/tracer.ts.
 *
 * When VOYAGE_API_KEY or RAG_PG_URL are unset, the subsystem returns a
 * disabled Retriever (every retrieve() returns no chunks) so the citation
 * finder degrades gracefully on systems without a corpus configured.
 *
 * @package   AgentForge
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `pg` ships its own runtime types but @types/pg is not installed; the
// surface we need (Pool with .query / .end) is tiny, so declare it
// locally rather than pull in a heavy ambient module.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-expect-error pg is CJS without bundled types — local interface is below.
import pg from 'pg';

interface PgPoolLike {
    query<R>(sql: string, params?: ReadonlyArray<unknown>): Promise<{ rows: R[] }>;
    end(): Promise<void>;
}
interface PgNamespaceLike {
    Pool: new (cfg: { connectionString: string }) => PgPoolLike;
}

import type { LlmTracer } from '../types/observability.ts';

import { chunkDocument } from './chunker.ts';
import { buildVoyageEmbedder } from './embedder.ts';
import { buildRetriever, CohereReranker, IdentityReranker, type Retriever } from './retriever.ts';
import { buildPgChunkStore, type PgQueryRunner } from './store.ts';
import type { ChunkStore, EmbeddedChunk, Embedder, Reranker } from './types.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const DEFAULT_CORPUS_DIR = join(HERE, '..', '..', 'rag', 'corpus');

export interface BuildRagSubsystemDeps {
    readonly voyageApiKey: string | undefined;
    readonly cohereApiKey: string | undefined;
    readonly pgUrl: string | undefined;
    readonly indexVersion: string;
    readonly tracer: LlmTracer;
    /** Override the corpus directory (tests). Defaults to agent/rag/corpus. */
    readonly corpusDir?: string;
    /** Override the chunk store (tests). When set, pgUrl is ignored. */
    readonly storeOverride?: ChunkStore;
    /** Override the embedder (tests). When set, voyageApiKey is ignored. */
    readonly embedderOverride?: Embedder;
    /** Override the reranker (tests). Defaults to Cohere or Identity. */
    readonly rerankerOverride?: Reranker;
    /** Logger for boot diagnostics. */
    readonly log?: (entry: { level: 'info' | 'warn' | 'error'; msg: string; [k: string]: unknown }) => void;
}

export interface RagIndexResult {
    /** True when store.count() > 0 already; we did NOT re-embed. */
    readonly alreadyIndexed: boolean;
    /** Total chunks present in the store after the call returns. */
    readonly chunks: number;
}

export interface RagSubsystem {
    /** Null when RAG is disabled (missing Voyage key or pg URL). */
    readonly retriever: Retriever | null;
    /** True iff retriever !== null. */
    readonly enabled: boolean;
    /**
     * If the chunk store is empty, index the corpus once. Otherwise no-op.
     * Logs INFO on success; logs WARN and returns alreadyIndexed=true with
     * chunks=0 if Voyage / pg are unreachable.
     */
    indexCorpusIfEmpty(): Promise<RagIndexResult>;
    /** Close the underlying pg pool, if any. */
    close(): Promise<void>;
}

const DISABLED: RagSubsystem = {
    retriever: null,
    enabled: false,
    async indexCorpusIfEmpty() {
        return { alreadyIndexed: true, chunks: 0 };
    },
    async close() {},
};

/**
 * Wrap an Embedder so each .embed() call records a `rag.embed` generation
 * with input/output token estimates and nests under the active span.
 */
export function withTracedEmbed(embedder: Embedder, tracer: LlmTracer): Embedder {
    return {
        dim: embedder.dim,
        model: embedder.model,
        async embed(texts) {
            // Quick token estimate so the Langfuse waterfall shows
            // approximate cost; voyage-3-lite charges per input token.
            const totalChars = texts.reduce((a, t) => a + t.length, 0);
            const inputTokens = Math.max(1, Math.ceil(totalChars / 4));
            return tracer.generationFrame(
                {
                    name: 'rag.embed',
                    model: embedder.model,
                    input: { count: texts.length, totalChars },
                    output: { count: texts.length, dim: embedder.dim },
                    inputTokens,
                    outputTokens: 0,
                },
                () => embedder.embed(texts),
            );
        },
    };
}

/**
 * Wrap a Reranker so each .rerank() call records a `rag.rerank` generation
 * and nests under the active span.
 */
export function withTracedRerank(reranker: Reranker, tracer: LlmTracer, modelLabel: string): Reranker {
    return {
        async rerank(args) {
            const inputTokens = Math.max(
                1,
                Math.ceil(args.documents.reduce((a, d) => a + d.text.length, 0) / 4),
            );
            return tracer.generationFrame(
                {
                    name: 'rag.rerank',
                    model: modelLabel,
                    input: { query: args.query.slice(0, 240), documentCount: args.documents.length, topK: args.topK },
                    output: { topK: args.topK },
                    inputTokens,
                    outputTokens: 0,
                },
                () => reranker.rerank(args),
            );
        },
    };
}

/**
 * Wrap a Retriever so each .retrieve() call lives in a `rag.search` span.
 * The inner embed and rerank generations auto-parent under this span via
 * the tracer's AsyncLocalStorage, so the Langfuse tree renders:
 *
 *   rag.search
 *     ├── rag.embed
 *     └── rag.rerank
 */
export function withTracedSearch(retriever: Retriever, tracer: LlmTracer): Retriever {
    return {
        async retrieve(args) {
            return tracer.span(
                'rag.search',
                async (span) => {
                    const result = await retriever.retrieve(args);
                    span.setAttribute('query', args.query.slice(0, 240));
                    span.setAttribute('topK', args.k ?? 5);
                    span.setAttribute('chunkCount', result.chunks.length);
                    span.setStatus('ok');
                    return result;
                },
            );
        },
    };
}

/**
 * Compose VoyageEmbedder + PgChunkStore + CohereReranker (or fallback).
 * Returns DISABLED when essential config is missing — the caller can
 * still invoke indexCorpusIfEmpty() / retrieve() and gets safe defaults.
 */
export function buildRagSubsystem(deps: BuildRagSubsystemDeps): RagSubsystem {
    const log = deps.log ?? noopLog;

    // Embedder — Voyage required unless test override supplied.
    let embedder: Embedder | null = deps.embedderOverride ?? null;
    if (!embedder) {
        if (!deps.voyageApiKey) {
            log({ level: 'warn', msg: 'rag.subsystem disabled (no VOYAGE_API_KEY)' });
            return DISABLED;
        }
        embedder = buildVoyageEmbedder({ apiKey: deps.voyageApiKey });
    }

    // Store — pgvector required unless test override supplied.
    let store: ChunkStore | null = deps.storeOverride ?? null;
    let pool: PgPoolLike | null = null;
    if (!store) {
        if (!deps.pgUrl) {
            log({ level: 'warn', msg: 'rag.subsystem disabled (no RAG_PG_URL)' });
            return DISABLED;
        }
        try {
            // pg is CJS — `pg.Pool` is the constructor on the namespace
            // export. The pool itself is created lazily; the first query
            // is what actually connects, so a bad URL here doesn't crash
            // boot — it just shows up as a failed corpus index later.
            const ns = pg as unknown as PgNamespaceLike;
            pool = new ns.Pool({ connectionString: deps.pgUrl });
            const runner: PgQueryRunner = {
                query: <R>(sql: string, params?: ReadonlyArray<unknown>) =>
                    (pool as PgPoolLike).query<R>(sql, params),
            };
            store = buildPgChunkStore({ pg: runner });
        } catch (err) {
            log({
                level: 'warn',
                msg: 'rag.subsystem disabled (pg connection failed)',
                error: err instanceof Error ? err.message : String(err),
            });
            return DISABLED;
        }
    }

    // Reranker — Cohere preferred, Identity fallback.
    let reranker: Reranker;
    if (deps.rerankerOverride) {
        reranker = deps.rerankerOverride;
    } else if (deps.cohereApiKey) {
        reranker = new CohereReranker({ apiKey: deps.cohereApiKey });
    } else {
        log({ level: 'warn', msg: 'rag.subsystem using IdentityReranker (no COHERE_API_KEY)' });
        reranker = new IdentityReranker();
    }

    const tracedEmbedder = withTracedEmbed(embedder, deps.tracer);
    const rerankerLabel = deps.cohereApiKey ? 'cohere/rerank-v3.5' : 'identity-rerank';
    const tracedReranker = withTracedRerank(reranker, deps.tracer, rerankerLabel);
    const innerRetriever = buildRetriever({
        embedder: tracedEmbedder,
        store,
        reranker: tracedReranker,
    });
    const tracedRetriever = withTracedSearch(innerRetriever, deps.tracer);

    const corpusDir = deps.corpusDir ?? DEFAULT_CORPUS_DIR;

    return {
        retriever: tracedRetriever,
        enabled: true,
        async indexCorpusIfEmpty() {
            try {
                const existing = await (store as ChunkStore).count();
                if (existing > 0) {
                    log({ level: 'info', msg: 'corpus.skip', chunks: existing });
                    return { alreadyIndexed: true, chunks: existing };
                }
            } catch (err) {
                log({
                    level: 'warn',
                    msg: 'corpus.count_failed',
                    error: err instanceof Error ? err.message : String(err),
                });
                return { alreadyIndexed: true, chunks: 0 };
            }

            const allChunks = readCorpusChunks(corpusDir);
            if (allChunks.length === 0) {
                log({ level: 'warn', msg: 'corpus.empty', dir: corpusDir });
                return { alreadyIndexed: true, chunks: 0 };
            }

            try {
                const vectors = await (embedder as Embedder).embed(allChunks.map((c) => c.text));
                if (vectors.length !== allChunks.length) {
                    throw new Error(
                        `corpus index: embedder returned ${vectors.length} vectors for ${allChunks.length} chunks`,
                    );
                }
                const embedded: EmbeddedChunk[] = allChunks.map((c, i) => ({
                    ...c,
                    embedding: vectors[i] as ReadonlyArray<number>,
                }));
                const upsert = await (store as ChunkStore).upsert(embedded);
                log({
                    level: 'info',
                    msg: 'corpus.indexed',
                    chunks: allChunks.length,
                    inserted: upsert.inserted,
                    updated: upsert.updated,
                    indexVersion: deps.indexVersion,
                });
                return { alreadyIndexed: false, chunks: allChunks.length };
            } catch (err) {
                log({
                    level: 'error',
                    msg: 'corpus.index_failed',
                    error: err instanceof Error ? err.message : String(err),
                });
                return { alreadyIndexed: false, chunks: 0 };
            }
        },
        async close() {
            if (pool) await pool.end().catch(() => undefined);
        },
    };
}

function readCorpusChunks(corpusDir: string) {
    let files: string[];
    try {
        files = readdirSync(corpusDir).filter((f) => f.endsWith('.md')).sort();
    } catch {
        return [];
    }
    return files.flatMap((f) => {
        try {
            return chunkDocument(readFileSync(join(corpusDir, f), 'utf8'));
        } catch {
            return [];
        }
    });
}

function noopLog(_entry: { level: 'info' | 'warn' | 'error'; msg: string; [k: string]: unknown }): void {
    /* default: silent */
}
