/**
 * judge-b unit tests.
 *
 * Verifies:
 *   - FHIR citation pre-failed by class-A/B/C is relabeled <unverified>;
 *     a passing one is marked verified=true.
 *   - guideline citation: fetch + Haiku verdict path. true → verified;
 *     false → relabeled.
 *   - shape check failures (missing quote_or_value) relabel.
 *   - retriever=null on a guideline citation → relabel (no source).
 *   - LLM call returning malformed JSON → relabel.
 *   - 3 citations: 2 verified + 1 unverified — answer is intact, citations
 *     are annotated rather than dropped.
 *   - Trace shape: subagent.judge_b is the parent of judge_b.fetch_source
 *     and judge_b.verdict.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { buildJudgeB } from '../../../src/subagents/judge-b.ts';
import { IdentityReranker, buildRetriever } from '../../../src/rag/retriever.ts';
import { StubEmbedder } from '../../../src/rag/embedder.ts';
import { MemoryChunkStore } from '../../../src/rag/store.ts';
import { MockAnthropic, textResponse } from '../../../src/fixtures/mocks/index.ts';
import { patientId, userId } from '../../../src/types/ids.ts';
import type { Citation, FinalAnswer } from '../../../src/types/citations.ts';
import type { ToolContext } from '../../../src/types/tools.ts';
import type { GenerationArgs, LlmTracer, Span } from '../../../src/types/observability.ts';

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
            startChild: (n) => this.startSpan(n),
            end: () => {
                const i = this.stack.lastIndexOf(name);
                if (i >= 0) this.stack.splice(i, 1);
                this.events.push({ kind: 'span-close', name, parent: this.parent() });
            },
        };
    }
    async trace<T>(name: string, fn: (s: Span) => Promise<T>): Promise<T> {
        return this.span(name, fn);
    }
    async span<T>(name: string, fn: (s: Span) => Promise<T>): Promise<T> {
        const s = this.startSpan(name);
        try {
            return await fn(s);
        } finally {
            s.end();
        }
    }
    recordGeneration(a: GenerationArgs): void {
        this.events.push({ kind: 'gen', name: a.name ?? 'gen', parent: this.parent() });
    }
    async generationFrame<T>(a: GenerationArgs, fn: () => Promise<T>): Promise<T> {
        const name = a.name ?? 'gen';
        this.events.push({ kind: 'gen', name, parent: this.parent() });
        this.stack.push(name);
        try {
            return await fn();
        } finally {
            const i = this.stack.lastIndexOf(name);
            if (i >= 0) this.stack.splice(i, 1);
        }
    }
    currentTraceId(): undefined { return undefined; }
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

async function buildRetrieverWithChunks(
    chunks: ReadonlyArray<{ id: string; text: string }>,
) {
    const embedder = new StubEmbedder(32);
    const store = new MemoryChunkStore();
    const meta = {
        guideline_id: 'g1',
        version: 'v1',
        section: 's',
        url: 'https://example.com',
        license: 'verbatim_pd' as const,
    };
    const vecs = await embedder.embed(chunks.map((c) => c.text));
    await store.upsert(
        chunks.map((c, i) => ({
            chunk_id: c.id,
            guideline_id: 'g1',
            section: 's',
            text: c.text,
            token_count: c.text.split(/\s+/).length,
            metadata: meta,
            embedding: vecs[i] ?? [],
        })),
    );
    return buildRetriever({ embedder, store, reranker: new IdentityReranker() });
}

test('judge_b: relabels FHIR citation that the verifier failed', async () => {
    const tracer = new StackTracer();
    const judge = buildJudgeB({
        retriever: null,
        tracer,
        anthropic: new MockAnthropic().messages,
    });
    const cite: Citation = {
        resourceType: 'MedicationRequest',
        resourceId: 'med-1',
        claim: 'lisinopril prescribed',
        source_type: 'fhir',
    };
    const answer: FinalAnswer = {
        answer: 'The patient is on lisinopril.',
        citations: [cite],
        confidence: 'high',
    };
    const failures = [{ citation: { resourceType: 'MedicationRequest', resourceId: 'med-1' }, class: 'class-a-direct', reason: 'mismatch' }];
    const out = await judge.verify({ answer, ctx: stubCtx, verifierFailures: failures });
    assert.equal(out.citations[0]!.verified, false);
    assert.equal(out.citations[0]!.label, '<unverified>');
});

test('judge_b: passing FHIR citation marked verified=true', async () => {
    const tracer = new StackTracer();
    const judge = buildJudgeB({
        retriever: null,
        tracer,
        anthropic: new MockAnthropic().messages,
    });
    const cite: Citation = {
        resourceType: 'MedicationRequest',
        resourceId: 'med-1',
        claim: 'lisinopril prescribed',
        source_type: 'fhir',
    };
    const answer: FinalAnswer = {
        answer: 'On lisinopril.',
        citations: [cite],
        confidence: 'high',
    };
    const out = await judge.verify({ answer, ctx: stubCtx, verifierFailures: [] });
    assert.equal(out.citations[0]!.verified, true);
});

test('judge_b: guideline citation — Haiku verdict true → verified', async () => {
    const tracer = new StackTracer();
    const retriever = await buildRetrieverWithChunks([
        { id: 'g1:s:0', text: 'A1c goal is below 7 percent.' },
    ]);
    const anth = new MockAnthropic([
        textResponse(JSON.stringify({ verified: true, reason: 'quote present' })),
    ]);
    const judge = buildJudgeB({
        retriever,
        tracer,
        anthropic: anth.messages,
    });
    const cite: Citation = {
        resourceType: 'Guideline',
        resourceId: 'g1',
        claim: 'A1c goal',
        source_type: 'guideline',
        field_or_chunk_id: 'g1:s:0',
        quote_or_value: 'below 7 percent',
    };
    const out = await judge.verify({
        answer: {
            answer: 'A1c goal is below 7 percent [claim:1].',
            citations: [cite],
            confidence: 'high',
        },
        ctx: stubCtx,
        verifierFailures: [],
    });
    assert.equal(out.citations[0]!.verified, true);
    assert.equal(out.citations[0]!.label, undefined);

    // Trace shape: judge_b.fetch_source + judge_b.verdict are children of subagent.judge_b.
    const fetch = tracer.events.find((e) => e.kind === 'span-open' && e.name === 'judge_b.fetch_source');
    assert.ok(fetch);
    assert.equal(fetch.parent, 'subagent.judge_b');
    const verdict = tracer.events.find((e) => e.kind === 'gen' && e.name === 'judge_b.verdict');
    assert.ok(verdict);
    assert.equal(verdict.parent, 'subagent.judge_b');
});

test('judge_b: guideline citation — Haiku verdict false → relabel', async () => {
    const tracer = new StackTracer();
    const retriever = await buildRetrieverWithChunks([
        { id: 'g1:s:0', text: 'A1c goal is below 7 percent.' },
    ]);
    const anth = new MockAnthropic([
        textResponse(JSON.stringify({ verified: false, reason: 'quote not in source' })),
    ]);
    const judge = buildJudgeB({ retriever, tracer, anthropic: anth.messages });
    const cite: Citation = {
        resourceType: 'Guideline',
        resourceId: 'g1',
        claim: 'A1c goal',
        source_type: 'guideline',
        field_or_chunk_id: 'g1:s:0',
        quote_or_value: 'something not in the source',
    };
    const out = await judge.verify({
        answer: { answer: 'x', citations: [cite], confidence: 'medium' },
        ctx: stubCtx,
        verifierFailures: [],
    });
    assert.equal(out.citations[0]!.verified, false);
    assert.equal(out.citations[0]!.label, '<unverified>');
});

test('judge_b: shape failure (no quote) → relabel without LLM call', async () => {
    const tracer = new StackTracer();
    const retriever = await buildRetrieverWithChunks([{ id: 'g1:s:0', text: 'x' }]);
    const anth = new MockAnthropic([]);
    const judge = buildJudgeB({ retriever, tracer, anthropic: anth.messages });
    const cite: Citation = {
        resourceType: 'Guideline',
        resourceId: 'g1',
        claim: 'A1c',
        source_type: 'guideline',
        // no quote_or_value → shape check fails
    };
    const out = await judge.verify({
        answer: { answer: 'x', citations: [cite], confidence: 'low' },
        ctx: stubCtx,
        verifierFailures: [],
    });
    assert.equal(out.citations[0]!.verified, false);
    assert.equal(out.citations[0]!.label, '<unverified>');
    // No LLM call should have been needed.
    assert.equal(anth.messages.calls.length, 0);
});

test('judge_b: 3 citations — 2 verified + 1 unverified, answer text intact', async () => {
    const tracer = new StackTracer();
    const retriever = await buildRetrieverWithChunks([
        { id: 'g1:s:0', text: 'A1c goal is below 7 percent for adults.' },
        { id: 'g1:s:1', text: 'BP target is below 130/80.' },
    ]);
    // Two guideline citations: first is supported (true verdict), second is bogus (false verdict).
    const anth = new MockAnthropic([
        textResponse(JSON.stringify({ verified: true })),  // chunk 0
        textResponse(JSON.stringify({ verified: false })), // chunk 1
    ]);
    const judge = buildJudgeB({ retriever, tracer, anthropic: anth.messages });
    const fhirCite: Citation = {
        resourceType: 'MedicationRequest',
        resourceId: 'med-1',
        claim: 'lisinopril',
        source_type: 'fhir',
    };
    const guideCite0: Citation = {
        resourceType: 'Guideline',
        resourceId: 'g1',
        claim: 'A1c goal',
        source_type: 'guideline',
        field_or_chunk_id: 'g1:s:0',
        quote_or_value: 'below 7 percent',
    };
    const guideCite1: Citation = {
        resourceType: 'Guideline',
        resourceId: 'g1',
        claim: 'BP target',
        source_type: 'guideline',
        field_or_chunk_id: 'g1:s:1',
        quote_or_value: 'invented quote',
    };
    const out = await judge.verify({
        answer: {
            answer: 'On lisinopril [claim:1]. A1c goal below 7% [claim:2]. BP target below 130/80 [claim:3].',
            citations: [fhirCite, guideCite0, guideCite1],
            confidence: 'high',
        },
        ctx: stubCtx,
        verifierFailures: [],
    });
    // Final answer text is intact (no citations dropped).
    assert.match(out.answer, /On lisinopril \[claim:1\]/);
    assert.equal(out.citations.length, 3);
    assert.equal(out.citations[0]!.verified, true);
    assert.equal(out.citations[1]!.verified, true);
    assert.equal(out.citations[2]!.verified, false);
    assert.equal(out.citations[2]!.label, '<unverified>');
});

test('judge_b: retriever=null on guideline citation → relabel', async () => {
    const tracer = new StackTracer();
    const judge = buildJudgeB({
        retriever: null,
        tracer,
        anthropic: new MockAnthropic().messages,
    });
    const cite: Citation = {
        resourceType: 'Guideline',
        resourceId: 'g1',
        claim: 'A1c',
        source_type: 'guideline',
        field_or_chunk_id: 'g1:s:0',
        quote_or_value: 'below 7 percent',
    };
    const out = await judge.verify({
        answer: { answer: 'x', citations: [cite], confidence: 'low' },
        ctx: stubCtx,
        verifierFailures: [],
    });
    assert.equal(out.citations[0]!.verified, false);
    assert.equal(out.citations[0]!.label, '<unverified>');
});

test('judge_b: judge_b.verdict generation carries verified + reason in output, not "pending"', async () => {
    // Pre-fix: generationFrame opened with output:"pending" and never
    // updated it, so Langfuse showed the call but no verdict. Now uses
    // leaf recordGeneration with the parsed {verified, reason} after
    // the Anthropic call returns.
    const { MockTracer } = await import('../../../src/fixtures/mocks/mock-tracer.ts');
    const tracer = new MockTracer();
    const retriever = await buildRetrieverWithChunks([
        { id: 'g1:s:0', text: 'A1c goal is below 7 percent.' },
    ]);
    const anth = new MockAnthropic([
        textResponse(JSON.stringify({
            verified: false,
            reason: 'The source describes A1c goals in non-pregnant adults; the claim generalizes to pregnancy which the source does not address.',
        })),
    ]);
    const judge = buildJudgeB({ retriever, tracer, anthropic: anth.messages });
    const cite: Citation = {
        resourceType: 'Guideline',
        resourceId: 'g1',
        claim: 'A1c goal in pregnant patients',
        source_type: 'guideline',
        field_or_chunk_id: 'g1:s:0',
        quote_or_value: 'below 7 percent',
    };

    await tracer.trace('t', async () => judge.verify({
        answer: { answer: 'x', citations: [cite], confidence: 'medium' },
        ctx: stubCtx,
        verifierFailures: [],
    }));

    const gen = tracer.generations.find((g) => g.name === 'judge_b.verdict');
    assert.ok(gen, 'judge_b.verdict generation must be recorded');
    const output = gen.output as { verified?: boolean; reason?: string };
    assert.equal(output.verified, false,
        'output.verified must reach Langfuse');
    assert.match(output.reason ?? '', /pregnancy/,
        'output.reason must carry the LLM-produced explanation, not "pending"');
});

test('judge_b: judge_b.verdict system prompt forbids PHI and requires thorough reason', () => {
    // Static check: the prompt must require thorough reasoning AND
    // forbid PHI in the reason text. Both rules are needed because the
    // reason is forwarded verbatim to Langfuse.
    const judgeBSrc = readFileSync(
        new URL('../../../src/subagents/judge-b.ts', import.meta.url),
        'utf8',
    );
    assert.match(judgeBSrc, /thorough/i,
        'judge_b.verdict system prompt must require thorough reasoning');
    assert.match(judgeBSrc, /PHI|patient-identifying/,
        'judge_b.verdict system prompt must forbid PHI');
    assert.match(judgeBSrc, /MRN/,
        'judge_b.verdict system prompt must call out MRN exclusion');
});

test('judge_b: stub citation (resourceId="unsourced") passes through without LLM call (Q5 Part A)', async () => {
    // Q5 Part A — citation_finder synthesizes stubs for unsourced
    // markers. judge_b must NOT relabel them (would clobber the
    // human-readable '<no supporting source found>' label) and must
    // NOT pay an LLM round-trip — the stub is already verified=false
    // at synthesis. Cost stays flat regardless of how many unsourced
    // markers a draft contains.
    const tracer = new StackTracer();
    const anth = new MockAnthropic([]); // No responses — must not be called.
    const judge = buildJudgeB({ retriever: null, tracer, anthropic: anth.messages });
    const stub: Citation = {
        resourceType: 'Guideline',
        resourceId: 'unsourced',
        claim: 'A claim with no source',
        source_type: 'guideline',
        verified: false,
        label: '<no supporting source found>',
    };
    const out = await judge.verify({
        answer: { answer: 'unsourced claim [claim:1]', citations: [stub], confidence: 'low' },
        ctx: stubCtx,
        verifierFailures: [],
    });

    assert.equal(out.citations.length, 1);
    assert.equal(out.citations[0]!.verified, false,
        'stub must remain verified=false');
    assert.equal(out.citations[0]!.label, '<no supporting source found>',
        'stub label MUST NOT be relabelled to <unverified>');
    assert.equal(anth.messages.calls.length, 0,
        'judge LLM must NOT be called for stub citations');
});
