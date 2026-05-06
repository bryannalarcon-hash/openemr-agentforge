/**
 * Supervisor end-to-end trace shape regression.
 *
 * Locks in the full hierarchical Langfuse trace tree the supervisor
 * sub-agent produces on a single /chat turn:
 *
 *   supervisor                                    (tracer.span)
 *     orchestrator.turn                           (loop-runner per round)
 *       llm-call                                  (generation)
 *         tool.<name>                             (FHIR retrieval — opt)
 *         tool.submit_draft                       (terminal tool)
 *     subagent.citation_finder                    (sibling under supervisor)
 *       rag.search                                (retriever's outer span)
 *         rag.embed                               (generation)
 *         rag.rerank                              (generation)
 *       citation_finder.attach                    (generation)
 *     tool.submit_final_answer                    (sibling under supervisor)
 *       subagent.judge_b                          (child of SFA)
 *         judge_b.fetch_source                    (per guideline citation)
 *         judge_b.verdict                         (per guideline citation; gen)
 *
 * Wires the REAL supervisor + citation_finder + judge_b builders with a
 * stubbed retriever and a scripted MockAnthropic so each LLM hop returns
 * the JSON each component expects. A regression that flattens the tree
 * (e.g. lost AsyncLocalStorage propagation; siblings instead of children)
 * fails this test. Fail fast = fail visible.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildSupervisorOrchestrator } from '../../../src/orchestrator/supervisor.ts';
import { buildOrchestrator } from '../../../src/orchestrator/agent.ts';
import { buildSubmitFinalAnswer } from '../../../src/tools/submit-final-answer.ts';
import { buildCitationFinder } from '../../../src/subagents/citation-finder.ts';
import { buildJudgeB } from '../../../src/subagents/judge-b.ts';
import {
    withTracedEmbed,
    withTracedRerank,
    withTracedSearch,
} from '../../../src/rag/subsystem.ts';
import { buildRetriever, IdentityReranker } from '../../../src/rag/retriever.ts';
import { StubEmbedder } from '../../../src/rag/embedder.ts';
import { MemoryChunkStore } from '../../../src/rag/store.ts';
import {
    MockAnthropic,
    MockConversationStore,
    MockFhirClient,
    MockJudgeLlm,
    MockKnowledgeAssets,
    MockPatientContextLoader,
    MockTokenSource,
    MockToolRegistry,
    MockVerifier,
    textResponse,
    toolUseResponse,
} from '../../../src/fixtures/mocks/index.ts';
import {
    conversationId,
    patientId,
    siteId,
    userId,
} from '../../../src/types/ids.ts';
import type { GenerationArgs, LlmTracer, Span } from '../../../src/types/observability.ts';
import type { OrchestratorEvent } from '../../../src/types/orchestrator.ts';

// ---------------------------------------------------------------------------
// Capturing tracer with parent-stack tracking (mirrors production
// AsyncLocalStorage semantics: the active parent at record time is the
// most recently opened span/generation).
// ---------------------------------------------------------------------------

interface RecordedEvent {
    readonly kind: 'span-open' | 'span-close' | 'gen';
    readonly name: string;
    readonly parent: string | null;
}

class StackTracer implements LlmTracer {
    public readonly events: RecordedEvent[] = [];
    private readonly stack: string[] = [];
    private parent(): string | null { return this.stack[this.stack.length - 1] ?? null; }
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
    async trace<T>(name: string, fn: (s: Span) => Promise<T>): Promise<T> { return this.span(name, fn); }
    async span<T>(name: string, fn: (s: Span) => Promise<T>): Promise<T> {
        const s = this.startSpan(name);
        try { return await fn(s); } finally { s.end(); }
    }
    recordGeneration(a: GenerationArgs): void {
        this.events.push({ kind: 'gen', name: a.name ?? 'gen', parent: this.parent() });
    }
    async generationFrame<T>(a: GenerationArgs, fn: () => Promise<T>): Promise<T> {
        const name = a.name ?? 'gen';
        this.events.push({ kind: 'gen', name, parent: this.parent() });
        this.stack.push(name);
        try { return await fn(); } finally {
            const i = this.stack.lastIndexOf(name);
            if (i >= 0) this.stack.splice(i, 1);
        }
    }
    currentTraceId(): undefined { return undefined; }
    async score(): Promise<void> {}
}

// ---------------------------------------------------------------------------
// End-to-end harness: supervisor + real sub-agents + stubbed RAG.
// ---------------------------------------------------------------------------

async function buildHarness() {
    const tracer = new StackTracer();

    // RAG: stub embedder + memory store, IdentityReranker. The retriever
    // must be tracer-wrapped exactly as main.ts wires it so the rag.search
    // span and rag.embed / rag.rerank generations show up.
    const embedder = withTracedEmbed(new StubEmbedder(32), tracer);
    const store = new MemoryChunkStore();
    const meta = {
        guideline_id: 'ada-2026',
        version: '2026',
        section: 'A1c Goals',
        url: 'https://example.com',
        license: 'paraphrase_cited' as const,
        authority: 'ADA',
    };
    const seedTexts = [
        'A1c goal in non-pregnant adults is generally below 7 percent per ADA 2026.',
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
    const reranker = withTracedRerank(new IdentityReranker(), tracer, 'identity-rerank');
    const retriever = withTracedSearch(buildRetriever({ embedder, store, reranker }), tracer);

    // Mock production deps for the supervisor.
    const fhir = new MockFhirClient();
    const knowledge = new MockKnowledgeAssets();
    const verifier = new MockVerifier();
    const judgeLlm = new MockJudgeLlm();
    const submit = buildSubmitFinalAnswer({ verifier, judgeLlm });
    const registry = new MockToolRegistry();
    registry.register(submit);
    const conversations = new MockConversationStore();
    const tokens = new MockTokenSource();
    const anthropic = new MockAnthropic();
    const contextLoader = new MockPatientContextLoader(fhir);

    // Real citation_finder + judge_b.
    const citationFinder = buildCitationFinder({
        retriever,
        tracer,
        anthropic: anthropic.messages,
    });
    const judgeB = buildJudgeB({
        retriever,
        tracer,
        anthropic: anthropic.messages,
    });

    const fallback = buildOrchestrator({
        anthropic: anthropic.messages,
        contextLoader,
        tools: registry,
        verifier,
        conversations,
        tracer,
        tokens,
        judgeLlm,
        fhir,
        knowledge,
    });

    const supervisor = buildSupervisorOrchestrator(
        {
            anthropic: anthropic.messages,
            contextLoader,
            tools: registry,
            verifier,
            conversations,
            tracer,
            tokens,
            judgeLlm,
            fhir,
            knowledge,
            citationFinder,
            judgeB,
        },
        fallback,
    );

    return { supervisor, anthropic, tracer, conversations };
}

test('supervisor: end-to-end trace shape — supervisor → {citation_finder, SFA → judge_b}', async () => {
    const h = await buildHarness();

    // Three scripted LLM rounds:
    //   1. Supervisor LLM: emit submit_draft with [claim:1] in the answer text.
    //   2. citation_finder.attach: pick the chunk_id we seeded.
    //   3. judge_b.verdict: confirm the quote is in the source.
    h.anthropic.messages.setScript([
        toolUseResponse('submit_draft', {
            answer: 'A1c goal in non-pregnant adults is below 7 percent per ADA 2026 [claim:1].',
            confidence: 'high',
        }),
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
        textResponse(
            JSON.stringify({ verified: true, reason: 'quote present in source' }),
        ),
    ]);

    const events: OrchestratorEvent[] = [];
    for await (const ev of h.supervisor.chat({
        conversationId: conversationId('conv-trace-shape'),
        userId: userId('user-A'),
        userToken: 'tok',
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        userMessage: 'What is the A1c goal for adults?',
    })) {
        events.push(ev);
    }

    // ---- Assertions on the trace tree (parent-name pairs) ----
    const ev = h.tracer.events;

    // 1. supervisor is the trace root (no parent).
    const supervisor = ev.find((e) => e.kind === 'span-open' && e.name === 'supervisor');
    assert.ok(supervisor, 'supervisor span missing');
    assert.equal(supervisor.parent, null);

    // 2. orchestrator.turn nests under supervisor.
    const orchTurn = ev.find((e) => e.kind === 'span-open' && e.name === 'orchestrator.turn');
    assert.ok(orchTurn, 'orchestrator.turn span missing');
    assert.equal(orchTurn.parent, 'supervisor');

    // 3. llm-call generation nests under orchestrator.turn.
    const llmCall = ev.find((e) => e.kind === 'gen' && e.name === 'llm-call');
    assert.ok(llmCall, 'llm-call generation missing');
    assert.equal(llmCall.parent, 'orchestrator.turn');

    // 4. tool.submit_draft nests under llm-call.
    const toolSubmitDraft = ev.find((e) => e.kind === 'span-open' && e.name === 'tool.submit_draft');
    assert.ok(toolSubmitDraft, 'tool.submit_draft span missing');
    assert.equal(toolSubmitDraft.parent, 'llm-call');

    // 5. subagent.citation_finder is a sibling under supervisor.
    const cf = ev.find((e) => e.kind === 'span-open' && e.name === 'subagent.citation_finder');
    assert.ok(cf, 'subagent.citation_finder span missing');
    assert.equal(cf.parent, 'supervisor');

    // 6. rag.search nests under citation_finder.
    const ragSearch = ev.find((e) => e.kind === 'span-open' && e.name === 'rag.search');
    assert.ok(ragSearch, 'rag.search span missing');
    assert.equal(ragSearch.parent, 'subagent.citation_finder');

    // 7. rag.embed and rag.rerank nest under rag.search.
    const ragEmbed = ev.find((e) => e.kind === 'gen' && e.name === 'rag.embed');
    assert.ok(ragEmbed, 'rag.embed generation missing');
    assert.equal(ragEmbed.parent, 'rag.search');

    const ragRerank = ev.find((e) => e.kind === 'gen' && e.name === 'rag.rerank');
    assert.ok(ragRerank, 'rag.rerank generation missing');
    assert.equal(ragRerank.parent, 'rag.search');

    // 8. citation_finder.attach generation nests under citation_finder.
    const cfAttach = ev.find((e) => e.kind === 'gen' && e.name === 'citation_finder.attach');
    assert.ok(cfAttach, 'citation_finder.attach generation missing');
    assert.equal(cfAttach.parent, 'subagent.citation_finder');

    // 9. tool.submit_final_answer is a sibling under supervisor (after citation_finder).
    const sfa = ev.find((e) => e.kind === 'span-open' && e.name === 'tool.submit_final_answer');
    assert.ok(sfa, 'tool.submit_final_answer span missing');
    assert.equal(sfa.parent, 'supervisor');

    // 10. subagent.judge_b nests under tool.submit_final_answer.
    const judgeB = ev.find((e) => e.kind === 'span-open' && e.name === 'subagent.judge_b');
    assert.ok(judgeB, 'subagent.judge_b span missing');
    assert.equal(judgeB.parent, 'tool.submit_final_answer');

    // 11. judge_b.fetch_source nests under subagent.judge_b.
    const fetchSrc = ev.find((e) => e.kind === 'span-open' && e.name === 'judge_b.fetch_source');
    assert.ok(fetchSrc, 'judge_b.fetch_source span missing');
    assert.equal(fetchSrc.parent, 'subagent.judge_b');

    // 12. judge_b.verdict generation nests under subagent.judge_b.
    const verdict = ev.find((e) => e.kind === 'gen' && e.name === 'judge_b.verdict');
    assert.ok(verdict, 'judge_b.verdict generation missing');
    assert.equal(verdict.parent, 'subagent.judge_b');

    // 13. The cited+verified answer reached the user.
    const final = events.find((e) => e.type === 'final');
    assert.ok(final && final.type === 'final');
    assert.match(final.answer.answer, /below 7 percent/);
    assert.equal(final.answer.citations.length, 1);
    assert.equal(final.answer.citations[0]!.verified, true);
    assert.equal(final.answer.citations[0]!.label, undefined);
});

test('supervisor: end-to-end shape — judge_b verdict false → answer ships with <unverified> citation, not dropped', async () => {
    const h = await buildHarness();
    h.anthropic.messages.setScript([
        toolUseResponse('submit_draft', {
            answer: 'A1c goal is below 9 percent per ADA 2026 [claim:1].',  // wrong
            confidence: 'high',
        }),
        textResponse(
            JSON.stringify({
                picks: [
                    { claim: 1, chunk_id: 'ada-2026:a1c-goals:0', quote: 'below 9 percent per ADA 2026' },
                ],
            }),
        ),
        textResponse(JSON.stringify({ verified: false, reason: 'quote not in source' })),
    ]);

    const events: OrchestratorEvent[] = [];
    for await (const ev of h.supervisor.chat({
        conversationId: conversationId('conv-trace-shape-2'),
        userId: userId('user-A'),
        userToken: 'tok',
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        userMessage: 'What is the A1c goal?',
    })) {
        events.push(ev);
    }

    const final = events.find((e) => e.type === 'final');
    assert.ok(final && final.type === 'final');
    // Answer text intact (not trimmed).
    assert.match(final.answer.answer, /below 9 percent/);
    // Citation kept but labeled <unverified>.
    assert.equal(final.answer.citations.length, 1);
    assert.equal(final.answer.citations[0]!.verified, false);
    assert.equal(final.answer.citations[0]!.label, '<unverified>');
});
