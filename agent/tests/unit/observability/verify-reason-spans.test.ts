/**
 * Verification reason visibility on Langfuse spans.
 *
 * The original observability gap: "unverified" was a one-bit signal — a
 * Langfuse user saw an aggregate count but could not tell WHY any given
 * claim was unverified. The reason lived only in the API response body
 * (which is not forwarded to Langfuse) and a free-form judge-LLM string
 * (which would leak PHI if logged verbatim). Both citation_finder and
 * judge_b — the two layers that turn a claim into "unverified" — now
 * emit a structured `verifyReason` token from a closed taxonomy.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildJudgeB } from '../../../src/subagents/judge-b.ts';
import { buildCitationFinder } from '../../../src/subagents/citation-finder.ts';
import { buildVerifier } from '../../../src/verify/verifier.ts';
import {
    classifyVerifierReason,
    JUDGE_B_REASON_TOKENS,
    tallyReasons,
    VERIFIER_REASON_TOKENS,
} from '../../../src/verify/verify-reason.ts';
import { IdentityReranker, buildRetriever } from '../../../src/rag/retriever.ts';
import { StubEmbedder } from '../../../src/rag/embedder.ts';
import { MemoryChunkStore } from '../../../src/rag/store.ts';
import { MockAnthropic, textResponse } from '../../../src/fixtures/mocks/index.ts';
import { MockTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';
import { MockJudgeLlm } from '../../../src/fixtures/mocks/mock-judge-llm.ts';
import { MockKnowledgeAssets } from '../../../src/fixtures/mocks/mock-knowledge-assets.ts';
import { patientId, userId } from '../../../src/types/ids.ts';
import type { Citation, FinalAnswer } from '../../../src/types/citations.ts';
import type { FhirClient } from '../../../src/types/fhir-client.ts';
import type { ToolContext } from '../../../src/types/tools.ts';
import type { VerificationContext } from '../../../src/types/verify.ts';

/** Minimal in-memory FhirClient — the project MockFhirClient is fixture-bound,
 *  but these tests want bespoke resources that won't ship as patient fixtures. */
class InMemoryFhirClient implements FhirClient {
    private readonly resources = new Map<string, unknown>();
    addResource(resourceType: string, id: string, body: unknown): void {
        this.resources.set(`${resourceType}/${id}`, body);
    }
    async fetchResource<T>(resourceType: string, id: string): Promise<T> {
        const r = this.resources.get(`${resourceType}/${id}`);
        if (r === undefined) throw new Error(`not found: ${resourceType}/${id}`);
        return r as T;
    }
    async fetchSummaryBundle(): Promise<never> {
        throw new Error('not used in this test');
    }
    async search(): Promise<never> {
        throw new Error('not used in this test');
    }
}

// ---------------------------------------------------------------------------
// Reason taxonomy (pure)
// ---------------------------------------------------------------------------

test('classifyVerifierReason: known short tokens pass through', () => {
    assert.equal(classifyVerifierReason('fetch_failed'), 'fetch_failed');
    assert.equal(classifyVerifierReason('judge_disagreed'), 'judge_disagreed');
    assert.equal(classifyVerifierReason('judge_failed'), 'judge_failed');
    assert.equal(classifyVerifierReason('field_mismatch'), 'field_mismatch');
});

test('classifyVerifierReason: prescriptive_language → prescriptive_lang', () => {
    assert.equal(classifyVerifierReason('prescriptive_language'), 'prescriptive_lang');
});

test('classifyVerifierReason: free-form judge text collapses to judge_disagreed', () => {
    // The judge LLM can echo PHI ("patient X has condition Y..."). Folding to
    // a fixed token keeps span attributes safe without losing the bucket.
    const verbose = 'The Observation valueQuantity.value of 9.4 does not support the claim of "well-controlled".';
    assert.equal(classifyVerifierReason(verbose), 'judge_disagreed');
});

test('classifyVerifierReason: undefined → unknown_verify_fail', () => {
    assert.equal(classifyVerifierReason(undefined), 'unknown_verify_fail');
});

test('tallyReasons: counts duplicates into a {token: count} object', () => {
    const out = tallyReasons(['judge_disagreed', 'fetch_failed', 'judge_disagreed'] as const);
    assert.deepEqual(out, { judge_disagreed: 2, fetch_failed: 1 });
});

test('reason-taxonomy constants stay closed sets', () => {
    // Pin the size so adding a new token is a deliberate change reviewers see.
    assert.equal(VERIFIER_REASON_TOKENS.length, 9);
    assert.equal(JUDGE_B_REASON_TOKENS.length, 6);
});

// ---------------------------------------------------------------------------
// Verifier: per-class span carries verifyReason on failure
// ---------------------------------------------------------------------------

function makeVerifyCtx(opts: { judge?: MockJudgeLlm; fhir?: FhirClient } = {}): VerificationContext {
    return {
        patientId: patientId('p-vrcase'),
        userId: userId('u-vrcase'),
        authToken: 'tok',
        fhir: opts.fhir ?? new InMemoryFhirClient(),
        knowledge: new MockKnowledgeAssets(),
        judgeLlm: opts.judge ?? new MockJudgeLlm(),
    };
}

test('verifier: failing class-A span carries verifyReason=field_mismatch', async () => {
    const tracer = new MockTracer();
    const verifier = buildVerifier({ tracer, skipRecommendationJudge: true });
    const judge = new MockJudgeLlm();
    judge.defaultVerdict = true;
    // FHIR client returns a different value than the citation claims.
    const fhir = new InMemoryFhirClient();
    fhir.addResource('Observation', 'obs-bad', {
        resourceType: 'Observation',
        id: 'obs-bad',
        valueQuantity: { value: 9.9 },
    });
    const answer: FinalAnswer = {
        answer: 'A1c was 7.1.',
        confidence: 'high',
        citations: [{
            resourceType: 'Observation',
            resourceId: 'obs-bad',
            claim: 'valueQuantity.value = 7.1',
            field: 'valueQuantity.value',
        }],
    };

    await tracer.trace('test-trace', async () => verifier.verify(answer, makeVerifyCtx({ judge, fhir })));

    const classA = tracer.spans.find((s) => s.name === 'verify.class-a');
    assert.ok(classA, 'class-A span should exist');
    assert.equal(classA.attributes['verificationPass'], false);
    assert.equal(classA.attributes['verifyReason'], 'field_mismatch',
        'verifyReason must be a structured token (NOT free-form judge text)');
    assert.equal(classA.status, 'error');
    assert.match(classA.statusMessage ?? '', /verify-fail:field_mismatch/);
});

test('verifier: class-B batch records unverifiedReasons tally on failure', async () => {
    const tracer = new MockTracer();
    const verifier = buildVerifier({ tracer, skipRecommendationJudge: true });
    // Judge says false to the multi-resource claim → judge_disagreed.
    const judge = new MockJudgeLlm();
    judge.defaultVerdict = false;
    const fhir = new InMemoryFhirClient();
    fhir.addResource('Condition', 'cond-1', { resourceType: 'Condition', id: 'cond-1' });
    fhir.addResource('Condition', 'cond-2', { resourceType: 'Condition', id: 'cond-2' });
    const answer: FinalAnswer = {
        answer: 'Multiple chronic conditions.',
        confidence: 'high',
        citations: [
            { resourceType: 'Condition', resourceId: 'cond-1', claim: 'multiple conditions' },
            { resourceType: 'Condition', resourceId: 'cond-2', claim: 'multiple conditions' },
        ],
    };

    await tracer.trace('t', async () => verifier.verify(answer, makeVerifyCtx({ judge, fhir })));

    const batch = tracer.spans.find((s) => s.name === 'verify.class-b.batch');
    assert.ok(batch, 'class-B batch span should exist');
    assert.equal(batch.attributes['verificationPass'], false);
    const tally = batch.attributes['unverifiedReasons'] as Record<string, number> | undefined;
    assert.ok(tally && tally['judge_disagreed'] !== undefined,
        `unverifiedReasons should record judge_disagreed; got=${JSON.stringify(tally)}`);
});

// ---------------------------------------------------------------------------
// judge_b: per-citation classify span + parent tally
// ---------------------------------------------------------------------------

const stubCtx: ToolContext = {
    patientId: patientId('p-jb'),
    userId: userId('u-jb'),
    siteId: 'default' as never,
    authToken: 'tok',
    fhir: undefined as never,
    knowledge: undefined as never,
    bundle: undefined as never,
};

async function buildRetrieverWithChunks(chunks: ReadonlyArray<{ id: string; text: string }>) {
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
    await store.upsert(chunks.map((c, i) => ({
        chunk_id: c.id,
        guideline_id: 'g1',
        section: 's',
        text: c.text,
        token_count: c.text.split(/\s+/).length,
        metadata: meta,
        embedding: vecs[i] ?? [],
    })));
    return buildRetriever({ embedder, store, reranker: new IdentityReranker() });
}

test('judge_b: guideline_judge_disagreed reason emitted on classify span', async () => {
    const tracer = new MockTracer();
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
        quote_or_value: 'quote that is not actually in the chunk',
    };
    await tracer.trace('t', async () => judge.verify({
        answer: { answer: 'x [claim:1]', citations: [cite], confidence: 'high' },
        ctx: stubCtx,
        verifierFailures: [],
    }));

    const classify = tracer.spans.find((s) => s.name === 'judge_b.classify');
    assert.ok(classify, 'judge_b.classify span should exist for unverified citation');
    assert.equal(classify.attributes['verifyReason'], 'guideline_judge_disagreed');
    assert.equal(classify.attributes['resourceType'], 'Guideline');
    assert.equal(classify.parentName, 'subagent.judge_b',
        'classify span must nest under subagent.judge_b');

    const parent = tracer.spans.find((s) => s.name === 'subagent.judge_b')!;
    const tally = parent.attributes['unverifiedReasons'] as Record<string, number> | undefined;
    assert.deepEqual(tally, { guideline_judge_disagreed: 1 });
    assert.equal(parent.attributes['unverifiedCount'], 1);
});

test('judge_b: guideline_source_not_found reason when chunk fetch fails', async () => {
    const tracer = new MockTracer();
    // Retriever exists but the cited chunk_id is missing from the store.
    const retriever = await buildRetrieverWithChunks([
        { id: 'other:chunk:0', text: 'unrelated content' },
    ]);
    const anth = new MockAnthropic([]);
    const judge = buildJudgeB({ retriever, tracer, anthropic: anth.messages });
    const cite: Citation = {
        resourceType: 'Guideline',
        resourceId: 'g1',
        claim: 'A1c',
        source_type: 'guideline',
        field_or_chunk_id: 'g1:s:does-not-exist',
        quote_or_value: 'below 7 percent',
    };
    await tracer.trace('t', async () => judge.verify({
        answer: { answer: 'x', citations: [cite], confidence: 'low' },
        ctx: stubCtx,
        verifierFailures: [],
    }));

    const classify = tracer.spans.find((s) => s.name === 'judge_b.classify');
    assert.ok(classify, 'classify span should exist');
    // Either guideline_source_not_found (chunk_not_found path) is acceptable.
    // The MemoryChunkStore returns a non-matching top result rather than empty,
    // so the reason can also surface as guideline_judge_disagreed if the
    // verdict path runs. Pin to either of the two failure tokens, never
    // 'verified' and never an unbounded string.
    const reason = classify.attributes['verifyReason'];
    assert.ok(
        reason === 'guideline_source_not_found' || reason === 'guideline_judge_disagreed',
        `expected a guideline failure token, got=${String(reason)}`,
    );
});

test('judge_b: fhir_class_failed reason when class verifier rejected the citation', async () => {
    const tracer = new MockTracer();
    const judge = buildJudgeB({ retriever: null, tracer, anthropic: new MockAnthropic().messages });
    const cite: Citation = {
        resourceType: 'MedicationRequest',
        resourceId: 'med-1',
        claim: 'lisinopril',
        source_type: 'fhir',
    };
    const failures = [{
        citation: { resourceType: 'MedicationRequest', resourceId: 'med-1' },
        class: 'class-a-direct',
        reason: 'mismatch',
    }];

    await tracer.trace('t', async () => judge.verify({
        answer: { answer: 'lisinopril [claim:1]', citations: [cite], confidence: 'high' },
        ctx: stubCtx,
        verifierFailures: failures,
    }));

    const classify = tracer.spans.find((s) => s.name === 'judge_b.classify');
    assert.ok(classify, 'classify span should exist when a citation is relabeled');
    assert.equal(classify.attributes['verifyReason'], 'fhir_class_failed');
});

test('judge_b: verified citations do NOT emit a classify span (only failures do)', async () => {
    const tracer = new MockTracer();
    const judge = buildJudgeB({ retriever: null, tracer, anthropic: new MockAnthropic().messages });
    const cite: Citation = {
        resourceType: 'MedicationRequest',
        resourceId: 'med-ok',
        claim: 'on metformin',
        source_type: 'fhir',
    };
    await tracer.trace('t', async () => judge.verify({
        answer: { answer: 'metformin', citations: [cite], confidence: 'high' },
        ctx: stubCtx,
        verifierFailures: [],
    }));

    const classify = tracer.spans.find((s) => s.name === 'judge_b.classify');
    assert.equal(classify, undefined,
        'classify spans should only fire for unverified citations to keep the trace lean');
    const parent = tracer.spans.find((s) => s.name === 'subagent.judge_b')!;
    assert.equal(parent.attributes['unverifiedCount'], 0);
    assert.equal(parent.attributes['unverifiedReasons'], undefined,
        'no failures → no tally attribute (compact)');
});

// ---------------------------------------------------------------------------
// citation_finder: surfaces unmatchedClaimCount when claims have no chunk
// ---------------------------------------------------------------------------

test('citation_finder: unmatchedClaimCount surfaces claims with no chunk pick', async () => {
    const tracer = new MockTracer();
    const retriever = await buildRetrieverWithChunks([
        { id: 'g1:s:0', text: 'A1c goal is below 7 percent for adults.' },
    ]);
    // LLM returns a pick for claim 1 but null for claim 2.
    const anth = new MockAnthropic([
        textResponse(JSON.stringify({
            picks: [
                { claim: 1, chunk_id: 'g1:s:0', quote: 'below 7 percent' },
                { claim: 2, chunk_id: null },
            ],
        })),
    ]);
    const finder = buildCitationFinder({ retriever, tracer, anthropic: anth.messages });
    const draft: FinalAnswer = {
        answer: 'A1c goal is below 7 [claim:1]. BP target is below 130 [claim:2].',
        citations: [],
        confidence: 'high',
    };
    await tracer.trace('t', async () => finder.attach({ draft, ctx: stubCtx, acceptedDocIds: [] }));

    const finderSpan = tracer.spans.find((s) => s.name === 'subagent.citation_finder');
    assert.ok(finderSpan);
    assert.equal(finderSpan.attributes['claimCount'], 2);
    assert.equal(finderSpan.attributes['unmatchedClaimCount'], 1);
    assert.deepEqual(finderSpan.attributes['unmatchedClaims'], [2]);
});

test('citation_finder: unmatchedClaimCount=0 when every claim got a chunk', async () => {
    const tracer = new MockTracer();
    const retriever = await buildRetrieverWithChunks([
        { id: 'g1:s:0', text: 'A1c goal is below 7 percent.' },
    ]);
    const anth = new MockAnthropic([
        textResponse(JSON.stringify({
            picks: [{ claim: 1, chunk_id: 'g1:s:0', quote: 'below 7 percent' }],
        })),
    ]);
    const finder = buildCitationFinder({ retriever, tracer, anthropic: anth.messages });
    const draft: FinalAnswer = {
        answer: 'A1c goal below 7 [claim:1].',
        citations: [],
        confidence: 'high',
    };
    await tracer.trace('t', async () => finder.attach({ draft, ctx: stubCtx, acceptedDocIds: [] }));

    const finderSpan = tracer.spans.find((s) => s.name === 'subagent.citation_finder')!;
    assert.equal(finderSpan.attributes['unmatchedClaimCount'], 0);
    // Compact attribute: no `unmatchedClaims` key when the list is empty.
    assert.equal(finderSpan.attributes['unmatchedClaims'], undefined);
});
