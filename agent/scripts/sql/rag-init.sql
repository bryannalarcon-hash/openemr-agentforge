-- W2 RAG schema bootstrap.
-- Run once against the rag database (RAG_PG_URL).
--
-- Requires the pgvector extension. On Railway, install via the Postgres
-- service settings (or run `CREATE EXTENSION` against the db with the
-- right role). Locally: `psql -d rag -c "CREATE EXTENSION vector;"`
--
-- Schema name is `rag`. Uses 512-d vectors to match `voyage-3-lite`.
-- If you switch embedder dim, drop and recreate the table OR migrate
-- the column dimensionality with `ALTER TABLE ... ALTER COLUMN embedding TYPE`.

CREATE SCHEMA IF NOT EXISTS rag;

-- pgvector
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS rag.chunks (
    chunk_id      TEXT PRIMARY KEY,
    guideline_id  TEXT NOT NULL,
    section       TEXT NOT NULL,
    text          TEXT NOT NULL,
    token_count   INTEGER NOT NULL,
    metadata      JSONB NOT NULL,
    embedding     vector(512) NOT NULL,
    text_tsv      tsvector GENERATED ALWAYS AS (to_tsvector('english', text)) STORED,
    inserted_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- BM25-style retrieval via tsvector + GIN.
CREATE INDEX IF NOT EXISTS chunks_text_tsv_idx ON rag.chunks USING GIN (text_tsv);

-- Dense ANN index. ivfflat is fine for the demo corpus (≈100 chunks).
-- Production with thousands of chunks should consider hnsw.
CREATE INDEX IF NOT EXISTS chunks_embedding_idx
    ON rag.chunks USING ivfflat (embedding vector_cosine_ops)
    WITH (lists = 16);

-- Helpful for re-indexing one document at a time.
CREATE INDEX IF NOT EXISTS chunks_guideline_idx ON rag.chunks (guideline_id);

-- Updated-at touch.
CREATE OR REPLACE FUNCTION rag.touch_updated_at() RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS chunks_touch_updated_at ON rag.chunks;
CREATE TRIGGER chunks_touch_updated_at
    BEFORE UPDATE ON rag.chunks
    FOR EACH ROW EXECUTE FUNCTION rag.touch_updated_at();
