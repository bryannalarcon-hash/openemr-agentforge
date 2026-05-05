/**
 * RAG-layer contracts for the W2 hybrid retriever.
 *
 * @package   AgentForge
 */

/** Frontmatter recorded at the top of every corpus document. */
export interface CorpusMetadata {
    guideline_id: string;
    version: string;
    section: string;
    url: string;
    /** 'verbatim_pd' = redistributable as-is (US-gov public domain).
     *  'paraphrase_cited' = the chunks paraphrase a copyrighted source;
     *  the answerer must cite the original URL and is not permitted to
     *  surface the paraphrased text as a verbatim quote. */
    license: 'verbatim_pd' | 'paraphrase_cited';
    /** Human-readable authority (e.g., USPSTF, CDC, ADA). */
    authority?: string;
}

/** A retrieval-ready chunk: chunked text + metadata + (optionally) the
 *  pre-computed embedding when in flight to / from the store. */
export interface CorpusChunk {
    chunk_id: string;
    guideline_id: string;
    section: string;
    text: string;
    /** Token count is informational; computed at chunk time. */
    token_count: number;
    metadata: CorpusMetadata;
}

/** Embedding vector + the chunk it belongs to. Stored in pgvector. */
export interface EmbeddedChunk extends CorpusChunk {
    embedding: ReadonlyArray<number>;
}

/** Voyage-style embedding client surface. */
export interface Embedder {
    embed(texts: ReadonlyArray<string>): Promise<ReadonlyArray<ReadonlyArray<number>>>;
    /** Embedding dimensionality (used for index DDL). */
    readonly dim: number;
    /** Model name (recorded with each row for debugging). */
    readonly model: string;
}

/** pgvector-backed chunk store. */
export interface ChunkStore {
    upsert(chunks: ReadonlyArray<EmbeddedChunk>): Promise<{ inserted: number; updated: number }>;
    count(): Promise<number>;
    /** Drop all chunks for a given guideline_id (used when re-indexing
     *  a single document at a higher RAG_INDEX_VERSION). */
    deleteByGuideline(guideline_id: string): Promise<number>;
    /** Hybrid retrieval. Returns top-N candidates from BM25 + dense fused
     *  before rerank. Caller passes the dense query embedding. */
    hybridSearch(args: {
        query: string;
        queryEmbedding: ReadonlyArray<number>;
        limit?: number;
    }): Promise<ReadonlyArray<EmbeddedChunk & { score: number }>>;
}

/** Reranker contract — Cohere by default, fallback bi-encoder. */
export interface Reranker {
    rerank(args: {
        query: string;
        documents: ReadonlyArray<EmbeddedChunk & { score: number }>;
        topK: number;
    }): Promise<ReadonlyArray<EmbeddedChunk & { score: number; rerank_score: number }>>;
}
