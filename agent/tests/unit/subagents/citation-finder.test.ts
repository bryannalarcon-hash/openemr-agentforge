/**
 * citation-finder unit tests.
 *
 * Covers:
 *   - DISABLED path when retriever is null → draft unchanged
 *   - parseClaimMarkers locates markers and pulls sentence context
 *   - happy path: stub retriever returns chunks; mock LLM picks chunk_ids;
 *     resulting answer carries one citation per pick
 *   - degraded LLM (malformed JSON) → no citations attached, draft unchanged
 *   - tracer shape: subagent.citation_finder span contains rag.search +
 *     citation_finder.attach generation as descendants
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildCitationFinder, parseClaimMarkers } from '../../../src/subagents/citation-finder.ts';
import { IdentityReranker } from '../../../src/rag/retriever.ts';
import { buildRetriever } from '../../../src/rag/retriever.ts';
import { StubEmbedder } from '../../../src/rag/embedder.ts';
import { MemoryChunkStore } from '../../../src/rag/store.ts';
import { withTracedEmbed, withTracedRerank, withTracedSearch } from '../../../src/rag/subsystem.ts';
import {
    MockAnthropic,
    textResponse,
} from '../../../src/fixtures/mocks/index.ts';
import { patientId, userId } from '../../../src/types/ids.ts';
import type { FinalAnswer } from '../../../src/types/citations.ts';
import type { ToolContext } from '../../../src/types/tools.ts';
import type {
    GenerationArgs,
    LlmTracer,
    Span,
} from '../../../src/types/observability.ts';

interface RecordedEvent {
    readonly kind: 'span-open' | 'span-close' | 'gen';
    readonly name: string;
    readonly parent: string | null;
}

class StackTracer implements LlmTracer {
    public readonly events: RecordedEvent[] = [];
    private readonly stack: string[] = [];

    private parent(): string | null {
        return this.stack[this.stack.length - 1] ?? null;
    }

    startSpan(name: string): Span {
        this.events.push({ kind: 'span-open', name, parent: this.parent() });
        this.stack.push(name);
        return {
            setAttribute() {},
            setStatus() {},
            startChild: (childName) => this.startSpan(childName),
            end: () => {
                const i = this.stack.lastIndexOf(name);
                if (i >= 0) this.stack.splice(i, 1);
                this.events.push({ kind: 'span-close', name, parent: this.parent() });
            },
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
        this.events.push({ kind: 'gen', name: args.name ?? 'gen', parent: this.parent() });
    }

    async generationFrame<T>(args: GenerationArgs, fn: () => Promise<T>): Promise<T> {
        const name = args.name ?? 'gen';
        this.events.push({ kind: 'gen', name, parent: this.parent() });
        this.stack.push(name);
        try {
            return await fn();
        } finally {
            const i = this.stack.lastIndexOf(name);
            if (i >= 0) this.stack.splice(i, 1);
        }
    }

    currentTraceId(): string | undefined {
        return undefined;
    }

    async score(): Promise<void> {}
}

const stubCtx: ToolContext = {
    patientId: patientId('p-1'),
    userId: userId('u-1'),
    siteId: 'default' as never,
    authToken: 'tok',
    fhir: undefined as never,
    knowledge: undefined as never,
    bundle: undefined as never,
};

test('parseClaimMarkers: finds 0/1/many markers and extracts sentence context', () => {
    assert.deepEqual(parseClaimMarkers('No markers here.'), []);

    const one = parseClaimMarkers(
        'The ADA recommends an A1c goal below 7% [claim:1] for most non-pregnant adults.',
    );
    assert.equal(one.length, 1);
    assert.equal(one[0]!.index, 1);
    assert.match(one[0]!.context, /A1c goal below 7%/);

    const many = parseClaimMarkers(
        'Statin grade B applies for ASCVD risk ≥ 10% [claim:1]. The patient is 58 [claim:2].',
    );
    assert.equal(many.length, 2);
    assert.equal(many[0]!.index, 1);
    assert.equal(many[1]!.index, 2);
});

test('citation-finder: DISABLED retriever → draft returned unchanged', async () => {
    const tracer = new StackTracer();
    const finder = buildCitationFinder({
        retriever: null,
        tracer,
        anthropic: new MockAnthropic().messages,
    });
    const draft: FinalAnswer = {
        answer: 'A1c goal is below 7% [claim:1].',
        citations: [],
        confidence: 'medium',
    };
    const out = await finder.attach({ draft, ctx: stubCtx, acceptedDocIds: [] });
    assert.equal(out.citations.length, 0);
    // citation_finder span still opens (so trace shape is consistent)
    const open = tracer.events.find((e) => e.kind === 'span-open' && e.name === 'subagent.citation_finder');
    assert.ok(open);
});

test('citation-finder: happy path — Haiku picks chunk → citation attached', async () => {
    const tracer = new StackTracer();
    const embedder = withTracedEmbed(new StubEmbedder(32), tracer);
    const store = new MemoryChunkStore();

    // Seed two chunks; the LLM will be told to pick one.
    const meta = {
        guideline_id: 'ada-2026',
        version: '2026',
        section: 'A1c Goals',
        url: 'https://example.com',
        license: 'paraphrase_cited' as const,
        authority: 'ADA',
    };
    const seedTexts = [
        'A1c goal for non-pregnant adults is generally below 7 percent per ADA 2026.',
        'Hypertension target is below 130/80 per ACC/AHA 2017.',
    ];
    const seedVecs = await new StubEmbedder(32).embed(seedTexts);
    await store.upsert(
        seedTexts.map((t, i) => ({
            chunk_id: `ada-2026:a1c-goals:${i}`,
            guideline_id: 'ada-2026',
            section: 'A1c Goals',
            text: t,
            token_count: t.split(/\s+/).length,
            metadata: meta,
            embedding: seedVecs[i] ?? [],
        })),
    );

    const retriever = withTracedSearch(
        buildRetriever({
            embedder,
            store,
            reranker: withTracedRerank(new IdentityReranker(), tracer, 'identity-rerank'),
        }),
        tracer,
    );

    // MockAnthropic returns the picks JSON as the LLM "output".
    const anth = new MockAnthropic([
        textResponse(
            JSON.stringify({
                picks: [
                    {
                        claim: 1,
                        chunk_id: 'ada-2026:a1c-goals:0',
                        quote: 'below 7 percent per ADA 2026',
                    },
                ],
            }),
        ),
    ]);

    const finder = buildCitationFinder({
        retriever,
        tracer,
        anthropic: anth.messages,
    });

    const draft: FinalAnswer = {
        answer: 'A1c goal in non-pregnant adults is below 7% [claim:1].',
        citations: [],
        confidence: 'high',
    };
    const out = await finder.attach({ draft, ctx: stubCtx, acceptedDocIds: [] });

    // 1. Citation attached.
    assert.equal(out.citations.length, 1);
    assert.equal(out.citations[0]!.resourceType, 'Guideline');
    assert.equal(out.citations[0]!.resourceId, 'ada-2026');
    assert.equal(out.citations[0]!.field_or_chunk_id, 'ada-2026:a1c-goals:0');
    assert.equal(out.citations[0]!.quote_or_value, 'below 7 percent per ADA 2026');

    // 2. Trace shape: rag.search and citation_finder.attach are descendants
    // of subagent.citation_finder.
    const ragSearch = tracer.events.find((e) => e.kind === 'span-open' && e.name === 'rag.search');
    assert.ok(ragSearch);
    assert.equal(ragSearch.parent, 'subagent.citation_finder');

    const attachGen = tracer.events.find((e) => e.kind === 'gen' && e.name === 'citation_finder.attach');
    assert.ok(attachGen);
    assert.equal(attachGen.parent, 'subagent.citation_finder');

    // rag.embed and rag.rerank nest under rag.search.
    const embedGen = tracer.events.find((e) => e.kind === 'gen' && e.name === 'rag.embed');
    const rerankGen = tracer.events.find((e) => e.kind === 'gen' && e.name === 'rag.rerank');
    assert.ok(embedGen);
    assert.ok(rerankGen);
    assert.equal(embedGen.parent, 'rag.search');
    assert.equal(rerankGen.parent, 'rag.search');
});

test('citation-finder: null pick → synthesizes a stub citation (Q5 Part A)', async () => {
    // Demo prep: a marker the LLM couldn't ground (chunk_id: null) used to
    // disappear silently — no chip rendered, no signal that the prose
    // contained an unsourced claim. The new behavior synthesizes a
    // verified=false stub citation labeled '<no supporting source found>'
    // so panel.js renders an amber-warning chip in the marker's slot.
    const tracer = new StackTracer();
    const embedder = new StubEmbedder(32);
    const store = new MemoryChunkStore();
    const meta = {
        guideline_id: 'ada-2026',
        version: '2026',
        section: 'A1c Goals',
        url: 'https://example.com',
        license: 'paraphrase_cited' as const,
        authority: 'ADA',
    };
    await store.upsert([
        {
            chunk_id: 'ada-2026:a1c-goals:0',
            guideline_id: 'ada-2026',
            section: 'A1c Goals',
            text: 'A1c goal for non-pregnant adults is generally below 7 percent.',
            token_count: 12,
            metadata: meta,
            embedding: (await embedder.embed(['ada a1c']))[0]!,
        },
    ]);
    const retriever = buildRetriever({ embedder, store, reranker: new IdentityReranker() });

    // LLM responds with chunk_id: null for claim 1 → no real source
    // found. Finder must synthesize a stub.
    const anth = new MockAnthropic([
        textResponse(JSON.stringify({ picks: [{ claim: 1, chunk_id: null }] })),
    ]);
    const finder = buildCitationFinder({ retriever, tracer, anthropic: anth.messages });

    const draft: FinalAnswer = {
        answer: 'Statin grade B applies for ASCVD risk ≥ 10% [claim:1].',
        citations: [],
        confidence: 'medium',
    };
    const out = await finder.attach({ draft, ctx: stubCtx, acceptedDocIds: [] });

    assert.equal(out.citations.length, 1, 'one marker → one stub citation');
    const stub = out.citations[0]!;
    assert.equal(stub.resourceType, 'Guideline');
    assert.equal(stub.resourceId, 'unsourced');
    assert.equal(stub.source_type, 'guideline');
    assert.equal(stub.verified, false);
    assert.equal(stub.label, '<no supporting source found>');
    assert.match(stub.claim, /Statin grade B/, 'stub.claim should carry the marker context');
});

test('citation-finder: marker with no LLM pick at all → also synthesizes a stub (Q5 Part A)', async () => {
    // Defensive case — the LLM might omit a claim entirely from its
    // picks[] array (instead of returning chunk_id:null). The finder
    // must still synthesize a stub for that marker so the chip slot
    // is filled.
    const tracer = new StackTracer();
    const embedder = new StubEmbedder(32);
    const store = new MemoryChunkStore();
    const meta = {
        guideline_id: 'ada-2026',
        version: '2026',
        section: 'A1c Goals',
        url: 'https://example.com',
        license: 'paraphrase_cited' as const,
        authority: 'ADA',
    };
    await store.upsert([
        {
            chunk_id: 'ada-2026:a1c-goals:0',
            guideline_id: 'ada-2026',
            section: 'A1c Goals',
            text: 'A1c goal for non-pregnant adults is generally below 7 percent.',
            token_count: 12,
            metadata: meta,
            embedding: (await embedder.embed(['ada a1c']))[0]!,
        },
    ]);
    const retriever = buildRetriever({ embedder, store, reranker: new IdentityReranker() });

    // LLM picks only claim 1, omits claim 2 entirely.
    const anth = new MockAnthropic([
        textResponse(JSON.stringify({
            picks: [{ claim: 1, chunk_id: 'ada-2026:a1c-goals:0', quote: 'below 7 percent' }],
        })),
    ]);
    const finder = buildCitationFinder({ retriever, tracer, anthropic: anth.messages });

    const draft: FinalAnswer = {
        answer: 'A1c goal is below 7% [claim:1]. BP target is below 130/80 [claim:2].',
        citations: [],
        confidence: 'medium',
    };
    const out = await finder.attach({ draft, ctx: stubCtx, acceptedDocIds: [] });

    assert.equal(out.citations.length, 2, 'two markers → real + stub');
    const real = out.citations.find((c) => c.resourceId === 'ada-2026');
    const stub = out.citations.find((c) => c.resourceId === 'unsourced');
    assert.ok(real, 'claim 1 should have a real ADA citation');
    assert.ok(stub, 'claim 2 should have a stub citation');
    assert.equal(stub!.verified, false);
    assert.equal(stub!.label, '<no supporting source found>');
});

test('citation-finder: pre-existing draft.citations are preserved alongside new stubs (Q5 Part A)', async () => {
    // The supervisor's submit_draft may include FHIR citations the LLM
    // emitted directly (chart-grounded claims). Those must survive the
    // citation_finder pass — appended new stubs must not displace them.
    const tracer = new StackTracer();
    const embedder = new StubEmbedder(32);
    const store = new MemoryChunkStore();
    const meta = {
        guideline_id: 'ada-2026',
        version: '2026',
        section: 'A1c Goals',
        url: 'https://example.com',
        license: 'paraphrase_cited' as const,
        authority: 'ADA',
    };
    await store.upsert([
        {
            chunk_id: 'ada-2026:a1c-goals:0',
            guideline_id: 'ada-2026',
            section: 'A1c Goals',
            text: 'A1c goal for non-pregnant adults is generally below 7 percent.',
            token_count: 12,
            metadata: meta,
            embedding: (await embedder.embed(['ada a1c']))[0]!,
        },
    ]);
    const retriever = buildRetriever({ embedder, store, reranker: new IdentityReranker() });
    // LLM returns chunk_id=null for the marker → forces a stub.
    const anth = new MockAnthropic([
        textResponse(JSON.stringify({ picks: [{ claim: 1, chunk_id: null }] })),
    ]);
    const finder = buildCitationFinder({ retriever, tracer, anthropic: anth.messages });

    const fhirCite = {
        resourceType: 'MedicationRequest',
        resourceId: 'med-elena-metformin',
        claim: 'patient is on metformin',
        source_type: 'fhir' as const,
    };
    const draft: FinalAnswer = {
        answer: 'Patient is on metformin and an ungrounded claim [claim:1].',
        citations: [fhirCite],
        confidence: 'high',
    };
    const out = await finder.attach({ draft, ctx: stubCtx, acceptedDocIds: [] });

    // Pre-existing FHIR cite preserved + new stub appended.
    assert.equal(out.citations.length, 2);
    assert.equal(out.citations[0]!.resourceId, 'med-elena-metformin',
        'pre-existing FHIR citation must come first');
    assert.equal(out.citations[1]!.resourceId, 'unsourced',
        'stub citation must be appended after pre-existing ones');
});

test('citation-finder: two markers both unsourced → two stubs in marker order (Q5 Part A)', async () => {
    // Pin the count + ordering for the multi-marker stub case so a
    // future refactor can't accidentally collapse multiple stubs
    // into one or reorder them.
    const tracer = new StackTracer();
    const embedder = new StubEmbedder(32);
    const store = new MemoryChunkStore();
    const meta = {
        guideline_id: 'g1',
        version: 'v1',
        section: 's',
        url: 'https://example.com',
        license: 'verbatim_pd' as const,
    };
    await store.upsert([
        {
            chunk_id: 'g1:s:0',
            guideline_id: 'g1',
            section: 's',
            text: 'unrelated chunk so retrieval has something to return',
            token_count: 6,
            metadata: meta,
            embedding: (await embedder.embed(['x']))[0]!,
        },
    ]);
    const retriever = buildRetriever({ embedder, store, reranker: new IdentityReranker() });
    const anth = new MockAnthropic([textResponse(JSON.stringify({ picks: [] }))]);
    const finder = buildCitationFinder({ retriever, tracer, anthropic: anth.messages });

    const draft: FinalAnswer = {
        answer: 'First unsourced thing [claim:1]. Second unsourced thing [claim:2].',
        citations: [],
        confidence: 'low',
    };
    const out = await finder.attach({ draft, ctx: stubCtx, acceptedDocIds: [] });

    assert.equal(out.citations.length, 2);
    assert.equal(out.citations[0]!.resourceId, 'unsourced');
    assert.equal(out.citations[1]!.resourceId, 'unsourced');
    assert.match(out.citations[0]!.claim, /First unsourced thing/);
    assert.match(out.citations[1]!.claim, /Second unsourced thing/);
});

test('citation-finder: malformed Haiku JSON → markers get stub citations (Q5 Part A)', async () => {
    const tracer = new StackTracer();
    const embedder = new StubEmbedder(32);
    const store = new MemoryChunkStore();
    const meta = {
        guideline_id: 'g1',
        version: 'v1',
        section: 's',
        url: 'https://example.com',
        license: 'verbatim_pd' as const,
    };
    await store.upsert([
        {
            chunk_id: 'g1:s:0',
            guideline_id: 'g1',
            section: 's',
            text: 'Some chunk text about clinical guidelines.',
            token_count: 5,
            metadata: meta,
            embedding: (await embedder.embed(['foo']))[0]!,
        },
    ]);
    const retriever = buildRetriever({ embedder, store, reranker: new IdentityReranker() });

    const anth = new MockAnthropic([textResponse('not-json-output')]);
    const finder = buildCitationFinder({
        retriever,
        tracer,
        anthropic: anth.messages,
    });

    const draft: FinalAnswer = {
        answer: 'Claim text here [claim:1].',
        citations: [],
        confidence: 'low',
    };
    const out = await finder.attach({ draft, ctx: stubCtx, acceptedDocIds: [] });
    // Q5 Part A: malformed-JSON path → tryParsePicks returns [] → every
    // marker gets a stub. Pre-Q5 behavior was 0 citations; we now
    // synthesize one per marker so the chip slot is filled.
    assert.equal(out.citations.length, 1);
    assert.equal(out.citations[0]!.resourceId, 'unsourced');
    assert.equal(out.citations[0]!.verified, false);
});
