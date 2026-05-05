/**
 * W2 hybrid RAG retriever.
 *
 * Pipeline:
 *   1. Embed the query with the configured Embedder.
 *   2. Hit the ChunkStore's hybridSearch (BM25 + dense fused via RRF).
 *   3. Rerank candidates via Cohere Rerank 3.5 (or fallback to dense top-k
 *      if the rerank API is unavailable / errors).
 *   4. Return top-k with citations populated per the W2 citation contract.
 *
 * The reranker is dependency-injected so tests can wire a no-op
 * (identity) reranker.
 *
 * @package   AgentForge
 */

import type { Citation } from '../types/citations.ts';
import type { ChunkStore, EmbeddedChunk, Embedder, Reranker } from './types.ts';

export interface BuildRetrieverDeps {
    readonly embedder: Embedder;
    readonly store: ChunkStore;
    readonly reranker: Reranker;
    readonly defaultK?: number;
    /** Hybrid candidate pool size. */
    readonly hybridLimit?: number;
}

export interface RetrievedChunk {
    chunk_id: string;
    guideline_id: string;
    section: string;
    text: string;
    rerank_score: number;
    citation: Citation;
}

export interface Retriever {
    retrieve(args: { query: string; k?: number }): Promise<{ chunks: RetrievedChunk[] }>;
}

export function buildRetriever(deps: BuildRetrieverDeps): Retriever {
    const defaultK = deps.defaultK ?? 5;
    const hybridLimit = deps.hybridLimit ?? 20;

    return {
        async retrieve({ query, k }) {
            const topK = k ?? defaultK;
            const [qVec] = await deps.embedder.embed([query]);
            if (!qVec) {
                return { chunks: [] };
            }
            const candidates = await deps.store.hybridSearch({
                query,
                queryEmbedding: qVec,
                limit: hybridLimit,
            });
            if (candidates.length === 0) {
                return { chunks: [] };
            }
            const reranked = await deps.reranker.rerank({ query, documents: candidates, topK });
            return {
                chunks: reranked.map((c) => ({
                    chunk_id: c.chunk_id,
                    guideline_id: c.guideline_id,
                    section: c.section,
                    text: c.text,
                    rerank_score: c.rerank_score,
                    citation: chunkToCitation(c),
                })),
            };
        },
    };
}

function chunkToCitation(c: EmbeddedChunk): Citation {
    return {
        resourceType: 'Guideline',
        resourceId: c.guideline_id,
        claim: c.text.slice(0, 240),
        source_type: 'guideline',
        page_or_section: c.section,
        field_or_chunk_id: c.chunk_id,
        quote_or_value: c.text.slice(0, 320),
    };
}

/**
 * Identity reranker — used when Cohere is unavailable. Truncates to topK
 * and copies score → rerank_score. NOT for production retrieval quality.
 */
export class IdentityReranker implements Reranker {
    async rerank({ documents, topK }: {
        query: string;
        documents: ReadonlyArray<EmbeddedChunk & { score: number }>;
        topK: number;
    }) {
        return documents.slice(0, topK).map((d) => ({ ...d, rerank_score: d.score }));
    }
}

/**
 * Cohere-backed reranker. Delegates ordering to Cohere Rerank 3.5.
 * Catches errors and falls back to identity (so retrieval doesn't go down
 * just because Cohere had a 5xx).
 */
export class CohereReranker implements Reranker {
    private readonly opts: {
        apiKey: string;
        model?: string;
        timeoutMs?: number;
        baseUrl?: string;
    };

    constructor(opts: {
        apiKey: string;
        model?: string;
        timeoutMs?: number;
        baseUrl?: string;
    }) {
        this.opts = opts;
    }

    async rerank({ query, documents, topK }: {
        query: string;
        documents: ReadonlyArray<EmbeddedChunk & { score: number }>;
        topK: number;
    }) {
        if (documents.length === 0) return [];
        const baseUrl = this.opts.baseUrl ?? 'https://api.cohere.com/v2';
        const model = this.opts.model ?? 'rerank-v3.5';
        const timeoutMs = this.opts.timeoutMs ?? 8_000;
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), timeoutMs);
        try {
            const res = await fetch(`${baseUrl}/rerank`, {
                method: 'POST',
                headers: {
                    'authorization': `Bearer ${this.opts.apiKey}`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify({
                    model,
                    query,
                    documents: documents.map((d) => d.text),
                    top_n: Math.min(topK, documents.length),
                }),
                signal: ac.signal,
            });
            if (!res.ok) {
                return new IdentityReranker().rerank({ query, documents, topK });
            }
            const json = (await res.json()) as { results?: Array<{ index: number; relevance_score: number }> };
            const out: Array<EmbeddedChunk & { score: number; rerank_score: number }> = [];
            for (const r of json.results ?? []) {
                const doc = documents[r.index];
                if (doc) {
                    out.push({ ...doc, rerank_score: r.relevance_score });
                }
            }
            return out;
        } catch {
            return new IdentityReranker().rerank({ query, documents, topK });
        } finally {
            clearTimeout(t);
        }
    }
}
