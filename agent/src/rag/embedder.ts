/**
 * Voyage AI embedding client.
 *
 * Wraps the Voyage HTTP API to embed an array of texts in one batched call.
 * Voyage was acquired by Anthropic in early 2025 and is the
 * Anthropic-aligned embedding partner; we use the SDK over HTTP rather
 * than via the (still-evolving) `voyageai` npm package to avoid
 * accidentally pulling in heavy transitive deps.
 *
 * Tests inject a `StubEmbedder` returning deterministic vectors so they
 * stay hermetic and free of API cost.
 *
 * @package   AgentForge
 */

import type { Embedder } from './types.ts';

const DEFAULT_MODEL = 'voyage-3-lite';
const DEFAULT_DIM = 512;
const VOYAGE_BASE = 'https://api.voyageai.com/v1';

export interface BuildVoyageEmbedderOptions {
    apiKey: string;
    model?: string;
    /** voyage-3-lite is 512-d; voyage-3 is 1024-d. */
    dim?: number;
    /** Override the API base for testing. */
    baseUrl?: string;
    /** Per-call timeout in ms. */
    timeoutMs?: number;
}

interface VoyageResponse {
    object?: string;
    data?: Array<{ embedding: number[]; index: number }>;
    model?: string;
    usage?: { total_tokens: number };
}

export function buildVoyageEmbedder(opts: BuildVoyageEmbedderOptions): Embedder {
    const model = opts.model ?? DEFAULT_MODEL;
    const dim = opts.dim ?? DEFAULT_DIM;
    const baseUrl = opts.baseUrl ?? VOYAGE_BASE;
    const timeoutMs = opts.timeoutMs ?? 30_000;

    return {
        dim,
        model,
        async embed(texts) {
            if (texts.length === 0) {
                return [];
            }
            const ac = new AbortController();
            const t = setTimeout(() => ac.abort(), timeoutMs);
            try {
                const res = await fetch(`${baseUrl}/embeddings`, {
                    method: 'POST',
                    headers: {
                        'authorization': `Bearer ${opts.apiKey}`,
                        'content-type': 'application/json',
                    },
                    body: JSON.stringify({
                        input: texts,
                        model,
                        input_type: 'document',
                    }),
                    signal: ac.signal,
                });
                if (!res.ok) {
                    const detail = await res.text().catch(() => '');
                    throw new Error(`voyage embed: HTTP ${res.status} ${detail.slice(0, 200)}`);
                }
                const json = (await res.json()) as VoyageResponse;
                if (!Array.isArray(json.data)) {
                    throw new Error('voyage embed: malformed response (no data[])');
                }
                // Sort by index to be safe.
                const ordered = [...json.data].sort((a, b) => a.index - b.index);
                return ordered.map((item) => item.embedding);
            } finally {
                clearTimeout(t);
            }
        },
    };
}

/**
 * Deterministic stub embedder for tests. Hashes each input text into a
 * fixed-dim vector so equal inputs produce equal vectors but different
 * inputs produce different ones. NOT for production retrieval quality.
 */
export class StubEmbedder implements Embedder {
    readonly dim: number;
    readonly model = 'stub-embedder';

    constructor(dim = 32) {
        this.dim = dim;
    }

    async embed(texts: ReadonlyArray<string>): Promise<ReadonlyArray<ReadonlyArray<number>>> {
        return texts.map((t) => this.hashVec(t));
    }

    private hashVec(text: string): number[] {
        const v = new Array<number>(this.dim).fill(0);
        for (let i = 0; i < text.length; i += 1) {
            const c = text.charCodeAt(i);
            v[i % this.dim] = (v[i % this.dim] ?? 0) + ((c % 17) - 8) / 8;
        }
        // L2 normalize so cosine similarity is well-behaved.
        let norm = 0;
        for (const x of v) norm += x * x;
        norm = Math.sqrt(norm) || 1;
        return v.map((x) => x / norm);
    }
}
