/**
 * pgvector-backed chunk store. Provides:
 *   - upsert (idempotent on chunk_id)
 *   - count
 *   - deleteByGuideline (re-index single document on RAG_INDEX_VERSION bump)
 *   - hybridSearch (tsvector BM25 + dense cosine, fused via reciprocal rank)
 *
 * Connection: deps.pg implements a tiny driver-agnostic interface so tests
 * can wire an in-memory `MemoryChunkStore` instead. Production wires
 * `pg`'s `Pool.query()`. The store layer is intentionally thin — most of
 * the SQL is in agent/scripts/sql/rag-init.sql.
 *
 * @package   AgentForge
 */

import type { ChunkStore, EmbeddedChunk } from './types.ts';

export interface PgQueryRunner {
    query<R = unknown>(sql: string, params?: ReadonlyArray<unknown>): Promise<{ rows: R[] }>;
}

export interface BuildPgChunkStoreDeps {
    readonly pg: PgQueryRunner;
    readonly schema?: string; // default 'rag'
}

interface ChunkRow {
    chunk_id: string;
    guideline_id: string;
    section: string;
    text: string;
    token_count: number;
    metadata: unknown;
    embedding: number[];
    score: number;
}

export function buildPgChunkStore(deps: BuildPgChunkStoreDeps): ChunkStore {
    const schema = deps.schema ?? 'rag';

    return {
        async upsert(chunks) {
            let inserted = 0;
            let updated = 0;
            for (const c of chunks) {
                const r = await deps.pg.query<{ inserted: boolean }>(
                    `INSERT INTO ${schema}.chunks (chunk_id, guideline_id, section, text, token_count, metadata, embedding)
                     VALUES ($1, $2, $3, $4, $5, $6, $7)
                     ON CONFLICT (chunk_id) DO UPDATE
                       SET guideline_id = EXCLUDED.guideline_id,
                           section      = EXCLUDED.section,
                           text         = EXCLUDED.text,
                           token_count  = EXCLUDED.token_count,
                           metadata     = EXCLUDED.metadata,
                           embedding    = EXCLUDED.embedding
                     RETURNING (xmax = 0) AS inserted`,
                    [
                        c.chunk_id,
                        c.guideline_id,
                        c.section,
                        c.text,
                        c.token_count,
                        JSON.stringify(c.metadata),
                        toPgVector(c.embedding),
                    ],
                );
                if (r.rows[0]?.inserted) inserted += 1;
                else updated += 1;
            }
            return { inserted, updated };
        },

        async count() {
            const r = await deps.pg.query<{ n: string }>(`SELECT COUNT(*)::text AS n FROM ${schema}.chunks`);
            return Number(r.rows[0]?.n ?? '0');
        },

        async deleteByGuideline(guideline_id) {
            const r = await deps.pg.query<{ n: string }>(
                `WITH d AS (DELETE FROM ${schema}.chunks WHERE guideline_id = $1 RETURNING 1)
                 SELECT COUNT(*)::text AS n FROM d`,
                [guideline_id],
            );
            return Number(r.rows[0]?.n ?? '0');
        },

        async hybridSearch({ query, queryEmbedding, limit }) {
            const k = Math.max(1, limit ?? 20);
            // BM25-via-tsvector + dense cosine, fused via reciprocal rank
            // fusion. The SQL below is portable to pgvector ≥0.6.
            const sql = `
              WITH dense AS (
                SELECT chunk_id, guideline_id, section, text, token_count, metadata, embedding,
                       1 - (embedding <=> $1::vector) AS dscore,
                       ROW_NUMBER() OVER (ORDER BY embedding <=> $1::vector ASC) AS rrank
                FROM ${schema}.chunks
                ORDER BY embedding <=> $1::vector ASC
                LIMIT $3
              ),
              sparse AS (
                SELECT chunk_id, guideline_id, section, text, token_count, metadata, embedding,
                       ts_rank_cd(text_tsv, plainto_tsquery('english', $2)) AS sscore,
                       ROW_NUMBER() OVER (ORDER BY ts_rank_cd(text_tsv, plainto_tsquery('english', $2)) DESC) AS srank
                FROM ${schema}.chunks
                WHERE text_tsv @@ plainto_tsquery('english', $2)
                ORDER BY ts_rank_cd(text_tsv, plainto_tsquery('english', $2)) DESC
                LIMIT $3
              ),
              fused AS (
                SELECT
                  COALESCE(d.chunk_id, s.chunk_id) AS chunk_id,
                  COALESCE(d.guideline_id, s.guideline_id) AS guideline_id,
                  COALESCE(d.section, s.section) AS section,
                  COALESCE(d.text, s.text) AS text,
                  COALESCE(d.token_count, s.token_count) AS token_count,
                  COALESCE(d.metadata, s.metadata) AS metadata,
                  COALESCE(d.embedding, s.embedding) AS embedding,
                  COALESCE(1.0 / (60 + d.rrank), 0) + COALESCE(1.0 / (60 + s.srank), 0) AS score
                FROM dense d
                FULL OUTER JOIN sparse s USING (chunk_id)
              )
              SELECT * FROM fused
              ORDER BY score DESC
              LIMIT $3`;
            const r = await deps.pg.query<ChunkRow>(sql, [toPgVector(queryEmbedding), query, k]);
            return r.rows.map((row) => ({
                chunk_id: row.chunk_id,
                guideline_id: row.guideline_id,
                section: row.section,
                text: row.text,
                token_count: row.token_count,
                metadata: row.metadata as EmbeddedChunk['metadata'],
                embedding: row.embedding,
                score: row.score,
            }));
        },
    };
}

function toPgVector(v: ReadonlyArray<number>): string {
    return `[${v.join(',')}]`;
}

/**
 * In-memory store for tests. Hybrid search is naive (cosine on dense +
 * substring on sparse, fused by sum) but exercises the same surface.
 */
export class MemoryChunkStore implements ChunkStore {
    private readonly chunks = new Map<string, EmbeddedChunk>();

    async upsert(chunks: ReadonlyArray<EmbeddedChunk>) {
        let inserted = 0;
        let updated = 0;
        for (const c of chunks) {
            if (this.chunks.has(c.chunk_id)) updated += 1;
            else inserted += 1;
            this.chunks.set(c.chunk_id, c);
        }
        return { inserted, updated };
    }

    async count() {
        return this.chunks.size;
    }

    async deleteByGuideline(guideline_id: string) {
        let n = 0;
        for (const [k, v] of this.chunks) {
            if (v.guideline_id === guideline_id) {
                this.chunks.delete(k);
                n += 1;
            }
        }
        return n;
    }

    async hybridSearch({ query, queryEmbedding, limit }: {
        query: string;
        queryEmbedding: ReadonlyArray<number>;
        limit?: number;
    }) {
        const k = limit ?? 20;
        const q = query.toLowerCase();
        const all = Array.from(this.chunks.values()).map((c) => {
            const d = cosine(c.embedding, queryEmbedding);
            const haystack = c.text.toLowerCase();
            // Boost weighted strongly so token-overlap dominates the
            // hashed-vector cosine: production uses real embeddings + BM25
            // where these signals are well-calibrated; this in-memory
            // stand-in just needs to be deterministic and prefer
            // lexical matches when present.
            const tokenHits = q.split(/\s+/).filter((tok) => tok.length > 2 && haystack.includes(tok)).length;
            const score = d + tokenHits * 1.0;
            return { ...c, score };
        });
        all.sort((a, b) => b.score - a.score);
        return all.slice(0, k);
    }
}

function cosine(a: ReadonlyArray<number>, b: ReadonlyArray<number>): number {
    let dot = 0;
    let na = 0;
    let nb = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i += 1) {
        const ai = a[i] ?? 0;
        const bi = b[i] ?? 0;
        dot += ai * bi;
        na += ai * ai;
        nb += bi * bi;
    }
    const denom = Math.sqrt(na) * Math.sqrt(nb);
    return denom === 0 ? 0 : dot / denom;
}
