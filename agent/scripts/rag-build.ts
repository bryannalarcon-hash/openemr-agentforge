/**
 * agent/scripts/rag-build.ts — index the W2 corpus into pgvector.
 *
 * Usage:
 *   node --experimental-strip-types agent/scripts/rag-build.ts [--dry-run]
 *
 * Reads every .md file under agent/rag/corpus/, chunks it, embeds via
 * Voyage, and upserts into rag.chunks. Idempotent on chunk_id.
 *
 * Bumping RAG_INDEX_VERSION (env) doesn't auto-trigger a re-embed; this
 * script does that work. Run after corpus edits or model upgrades.
 *
 * Env:
 *   VOYAGE_API_KEY          — required unless --dry-run
 *   VOYAGE_MODEL            — default voyage-3-lite
 *   RAG_PG_URL              — required unless --dry-run
 *   RAG_INDEX_VERSION       — informational; logged + recorded in metadata
 *
 * Exit codes:
 *   0 success
 *   1 fatal error (printed to stderr; no PHI involved — corpus is public)
 *
 * @package   AgentForge
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chunkDocument } from '../src/rag/chunker.ts';
import { buildVoyageEmbedder, StubEmbedder } from '../src/rag/embedder.ts';
import { buildPgChunkStore, MemoryChunkStore, type PgQueryRunner } from '../src/rag/store.ts';
import type { ChunkStore, EmbeddedChunk } from '../src/rag/types.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const CORPUS_DIR = join(HERE, '..', 'rag', 'corpus');

interface RunArgs {
    dryRun: boolean;
}

function parseArgs(argv: ReadonlyArray<string>): RunArgs {
    return { dryRun: argv.includes('--dry-run') };
}

async function loadStore(dryRun: boolean): Promise<ChunkStore> {
    if (dryRun) {
        return new MemoryChunkStore();
    }
    const url = process.env['RAG_PG_URL'];
    if (!url) {
        throw new Error('rag-build: RAG_PG_URL is required (or pass --dry-run)');
    }
    // Lazy-load pg so the script can run --dry-run without the dep installed.
    const { default: PgPkg } = await import(/* @vite-ignore */ 'pg').catch(() => {
        throw new Error("rag-build: 'pg' is not installed; run `npm install pg`");
    });
    const PgPool = (PgPkg as { Pool: new (cfg: unknown) => unknown }).Pool;
    const pool = new PgPool({ connectionString: url }) as {
        query(sql: string, params?: ReadonlyArray<unknown>): Promise<{ rows: unknown[] }>;
        end(): Promise<void>;
    };
    const runner: PgQueryRunner = {
        query: async <R>(sql: string, params?: ReadonlyArray<unknown>) =>
            pool.query(sql, params) as unknown as Promise<{ rows: R[] }>,
    };
    const store = buildPgChunkStore({ pg: runner });
    // Attach an end() method so we can clean up the pool. Cast is local.
    (store as unknown as { __end: () => Promise<void> }).__end = () => pool.end();
    return store;
}

async function main(argv: ReadonlyArray<string>): Promise<void> {
    const args = parseArgs(argv);
    const indexVersion = process.env['RAG_INDEX_VERSION'] ?? 'unset';
    const startedAt = Date.now();

    // eslint-disable-next-line no-console
    console.log(JSON.stringify({
        msg: 'rag-build: start',
        dryRun: args.dryRun,
        indexVersion,
        corpusDir: CORPUS_DIR,
    }));

    // Load corpus.
    const files = readdirSync(CORPUS_DIR)
        .filter((f) => f.endsWith('.md'))
        .map((f) => join(CORPUS_DIR, f))
        .sort();
    if (files.length === 0) {
        throw new Error(`rag-build: no .md files in ${CORPUS_DIR}`);
    }
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ msg: 'rag-build: corpus', files: files.length }));

    // Chunk.
    const allChunks = files.flatMap((file) => {
        const raw = readFileSync(file, 'utf8');
        return chunkDocument(raw);
    });
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ msg: 'rag-build: chunked', chunks: allChunks.length }));

    // Embed.
    const embedder = args.dryRun
        ? new StubEmbedder(32)
        : buildVoyageEmbedder({
            apiKey: requireEnv('VOYAGE_API_KEY'),
            model: process.env['VOYAGE_MODEL'] ?? 'voyage-3-lite',
        });
    const vectors = await embedder.embed(allChunks.map((c) => c.text));
    if (vectors.length !== allChunks.length) {
        throw new Error(`rag-build: embedder returned ${vectors.length} vectors for ${allChunks.length} chunks`);
    }
    const embedded: EmbeddedChunk[] = allChunks.map((c, i) => ({
        ...c,
        embedding: vectors[i] as ReadonlyArray<number>,
    }));
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ msg: 'rag-build: embedded', model: embedder.model, dim: embedder.dim }));

    // Store.
    const store = await loadStore(args.dryRun);
    const { inserted, updated } = await store.upsert(embedded);
    const total = await store.count();
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ msg: 'rag-build: upsert', inserted, updated, total }));

    const end = (store as unknown as { __end?: () => Promise<void> }).__end;
    if (end) await end();

    // eslint-disable-next-line no-console
    console.log(JSON.stringify({
        msg: 'rag-build: done',
        durationMs: Date.now() - startedAt,
    }));
}

function requireEnv(k: string): string {
    const v = process.env[k];
    if (!v) {
        throw new Error(`rag-build: env ${k} is required`);
    }
    return v;
}

main(process.argv.slice(2)).catch((err) => {
    // eslint-disable-next-line no-console
    console.error(JSON.stringify({
        msg: 'rag-build: failed',
        error: err instanceof Error ? err.message : String(err),
    }));
    process.exit(1);
});
