/**
 * SupervisorOrchestrator unit tests.
 *
 * Locks in the trace shape:
 *
 *   supervisor                               (tracer.span)
 *     orchestrator.turn                      (loop-runner)
 *       llm-call                             (generation)
 *         tool.submit_draft                  (terminal tool)
 *     subagent.citation_finder               (sibling under supervisor)
 *     tool.submit_final_answer               (sibling under supervisor)
 *       subagent.judge_b                     (child of tool.submit_final_answer)
 *
 * Stubs the citation_finder and judge_b sub-agents so the test focuses
 * on supervisor wiring; T3 / T4 cover the per-claim and per-citation
 * inner logic separately.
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
import type { CitationFinder } from '../../../src/subagents/citation-finder.ts';
import type { JudgeB } from '../../../src/subagents/judge-b.ts';
import type { GenerationArgs, LlmTracer, Span } from '../../../src/types/observability.ts';
import type { OrchestratorEvent } from '../../../src/types/orchestrator.ts';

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

/** Wrap the real T2-stub citation_finder with a call counter. The real
 *  builder opens the `subagent.citation_finder` span; we want both span
 *  emission AND a call counter for the test. */
function buildCountingCitationFinder(
    deps: Parameters<typeof buildCitationFinder>[0],
): CitationFinder & { calls: number } {
    const inner = buildCitationFinder(deps);
    const wrapped: CitationFinder & { calls: number } = {
        calls: 0,
        async attach(args) {
            wrapped.calls += 1;
            return inner.attach(args);
        },
    };
    return wrapped;
}

function buildCountingJudgeB(
    deps: Parameters<typeof buildJudgeB>[0],
): JudgeB & { calls: number } {
    const inner = buildJudgeB(deps);
    const wrapped: JudgeB & { calls: number } = {
        calls: 0,
        async verify(args) {
            wrapped.calls += 1;
            return inner.verify(args);
        },
    };
    return wrapped;
}

function buildHarness() {
    const tracer = new StackTracer();
    const fhir = new MockFhirClient();
    const knowledge = new MockKnowledgeAssets();
    const verifier = new MockVerifier();
    const judge = new MockJudgeLlm();
    const submit = buildSubmitFinalAnswer({ verifier, judgeLlm: judge });
    const registry = new MockToolRegistry();
    registry.register(submit);
    const conversations = new MockConversationStore();
    const tokens = new MockTokenSource();
    const anthropic = new MockAnthropic();
    const contextLoader = new MockPatientContextLoader(fhir);

    const fallback = buildOrchestrator({
        anthropic: anthropic.messages,
        contextLoader,
        tools: registry,
        verifier,
        conversations,
        tracer,
        tokens,
        judgeLlm: judge,
        fhir,
        knowledge,
    });

    const citationFinder = buildCountingCitationFinder({
        retriever: null,
        tracer,
        anthropic: anthropic.messages,
    });
    const judgeB = buildCountingJudgeB({
        retriever: null,
        tracer,
        anthropic: anthropic.messages,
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
            judgeLlm: judge,
            fhir,
            knowledge,
            citationFinder,
            judgeB,
        },
        fallback,
    );

    return { supervisor, anthropic, tracer, citationFinder, judgeB, conversations };
}

test('supervisor: trace shape — supervisor → tool.submit_draft, citation_finder, tool.submit_final_answer (judge_b inside)', async () => {
    const h = buildHarness();
    // LLM scripted response: produces a draft via submit_draft with one
    // FHIR citation so SFA's verifier-required-citations check passes.
    h.anthropic.messages.setScript([
        toolUseResponse('submit_draft', {
            answer: 'The patient has no active allergies on file [claim:1].',
            confidence: 'high',
            citations: [
                {
                    resource_type: 'Patient',
                    resource_id: 'patient-elena-rivera',
                    claim: 'The patient has no active allergies on file',
                    source_type: 'fhir',
                },
            ],
        }),
    ]);

    const events: OrchestratorEvent[] = [];
    for await (const ev of h.supervisor.chat({
        conversationId: conversationId('conv-supervisor-1'),
        userId: userId('user-A'),
        userToken: 'tok',
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        userMessage: 'Any allergies?',
    })) {
        events.push(ev);
    }

    // 1. Supervisor sub-agents fired.
    assert.equal(h.citationFinder.calls, 1, 'citation_finder should run once');
    assert.equal(h.judgeB.calls, 1, 'judge_b should run once');

    // 2. Trace shape — supervisor is the root.
    const supervisorOpen = h.tracer.events.find(
        (e) => e.kind === 'span-open' && e.name === 'supervisor',
    );
    assert.ok(supervisorOpen, 'supervisor span should open');

    // 3. citation_finder + tool.submit_final_answer are children of supervisor.
    const citationFinderOpen = h.tracer.events.find(
        (e) => e.kind === 'span-open' && e.name === 'subagent.citation_finder',
    );
    assert.ok(citationFinderOpen, 'subagent.citation_finder span should open');
    assert.equal(citationFinderOpen.parent, 'supervisor');

    const sfaOpen = h.tracer.events.find(
        (e) => e.kind === 'span-open' && e.name === 'tool.submit_final_answer',
    );
    assert.ok(sfaOpen, 'tool.submit_final_answer span should open');
    assert.equal(sfaOpen.parent, 'supervisor');

    // 4. judge_b nests INSIDE tool.submit_final_answer.
    const judgeBOpen = h.tracer.events.find(
        (e) => e.kind === 'span-open' && e.name === 'subagent.judge_b',
    );
    assert.ok(judgeBOpen, 'subagent.judge_b span should open');
    assert.equal(
        judgeBOpen.parent,
        'tool.submit_final_answer',
        'judge_b must nest under tool.submit_final_answer',
    );

    // 5. Final event yielded with the cited+verified answer.
    const finalEvent = events.find((e) => e.type === 'final');
    assert.ok(finalEvent, 'should yield a final event');
    if (finalEvent && finalEvent.type === 'final') {
        assert.match(finalEvent.answer.answer, /no active allergies/);
    }
});

test('supervisor: exposes intake_extractor when extractionStore is wired', async () => {
    // The supervisor builds its tool registry per-turn, then the loop runner
    // calls Anthropic with `tools=registry.list()`. Inspect the `tools`
    // arg of the first LLM call to confirm intake_extractor is on the
    // surface.
    const tracer = new StackTracer();
    const fhir = new MockFhirClient();
    const knowledge = new MockKnowledgeAssets();
    const verifier = new MockVerifier();
    const judge = new MockJudgeLlm();
    const submit = buildSubmitFinalAnswer({ verifier, judgeLlm: judge });
    const registry = new MockToolRegistry();
    registry.register(submit);
    const conversations = new MockConversationStore();
    const tokens = new MockTokenSource();
    const anthropic = new MockAnthropic();
    const contextLoader = new MockPatientContextLoader(fhir);

    const fallback = buildOrchestrator({
        anthropic: anthropic.messages,
        contextLoader,
        tools: registry,
        verifier,
        conversations,
        tracer,
        tokens,
        judgeLlm: judge,
        fhir,
        knowledge,
    });

    // Inline ExtractionSessionStore — same shape the production wiring
    // uses (Redis-backed); empty here is fine, the test only checks
    // surface-area, not behavior.
    const extractionStore = {
        async get() { return null; },
        async put() {},
        async clearConversation() {},
    };

    const supervisor = buildSupervisorOrchestrator(
        {
            anthropic: anthropic.messages,
            contextLoader,
            tools: registry,
            verifier,
            conversations,
            tracer,
            tokens,
            judgeLlm: judge,
            fhir,
            knowledge,
            citationFinder: buildCitationFinder({ retriever: null, tracer, anthropic: anthropic.messages }) as CitationFinder,
            judgeB: buildJudgeB({ retriever: null, tracer, anthropic: anthropic.messages }) as JudgeB,
            extractionStore,
        },
        fallback,
    );

    anthropic.messages.setScript([
        toolUseResponse('submit_draft', {
            answer: 'placeholder', confidence: 'low',
        }),
    ]);

    const events: OrchestratorEvent[] = [];
    for await (const ev of supervisor.chat({
        conversationId: conversationId('conv-intake-1'),
        userId: userId('user-A'),
        userToken: 'tok',
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        userMessage: 'check the lab pdf',
        attachedDocs: [{ documentId: 'doc-X', name: 'cmp.pdf', docType: 'lab_pdf' }],
    })) {
        events.push(ev);
    }

    const firstCall = anthropic.messages.calls[0];
    assert.ok(firstCall, 'orchestrator should have made at least one Anthropic call');
    const tools = firstCall.tools as Array<{ name: string }> | undefined;
    assert.ok(tools, 'tools[] should be passed to Anthropic');
    const names = tools.map((t) => t.name);
    assert.ok(names.includes('intake_extractor'),
        `expected intake_extractor in tools surface; got=${names.join(',')}`);
    assert.ok(names.includes('submit_draft'),
        'submit_draft should still be present');
    assert.ok(!names.includes('submit_final_answer'),
        'submit_final_answer should NOT be visible to the LLM');
});

test('supervisor: omits intake_extractor when no extractionStore is wired', async () => {
    // Keeping the dep optional matters — deployments without an
    // extraction store (older configs, fully hermetic test stacks)
    // should still get a working supervisor surface.
    const h = buildHarness();
    h.anthropic.messages.setScript([
        toolUseResponse('submit_draft', { answer: 'placeholder', confidence: 'low' }),
    ]);
    const events: OrchestratorEvent[] = [];
    for await (const ev of h.supervisor.chat({
        conversationId: conversationId('conv-intake-2'),
        userId: userId('user-A'),
        userToken: 'tok',
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        userMessage: 'noop',
    })) {
        events.push(ev);
    }
    const firstCall = h.anthropic.messages.calls[0];
    assert.ok(firstCall);
    const tools = (firstCall.tools as Array<{ name: string }> | undefined) ?? [];
    const names = tools.map((t) => t.name);
    assert.ok(!names.includes('intake_extractor'),
        `intake_extractor should be absent when extractionStore is unwired; got=${names.join(',')}`);
});

test('supervisor: yields no final when LLM produces no claims (falls back to draft)', async () => {
    const h = buildHarness();
    h.anthropic.messages.setScript([
        toolUseResponse('submit_draft', {
            answer: 'I cannot answer that question.',
            confidence: 'low',
            // No citations — supervisor short-circuits and yields the draft
            // without running tool.submit_final_answer (SFA requires
            // citations.minItems=1).
        }),
    ]);

    const events: OrchestratorEvent[] = [];
    for await (const ev of h.supervisor.chat({
        conversationId: conversationId('conv-supervisor-2'),
        userId: userId('user-A'),
        userToken: 'tok',
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        userMessage: 'something off-topic',
    })) {
        events.push(ev);
    }

    // citation_finder still runs (its job is to attach citations from the
    // corpus; no claims = no work, but the span is opened anyway so the
    // trace shape is consistent).
    assert.equal(h.citationFinder.calls, 1);
    // judge_b does NOT run when SFA is skipped — there are no citations to
    // verify.
    assert.equal(h.judgeB.calls, 0);
    // No tool.submit_final_answer span when SFA is skipped.
    const sfaOpen = h.tracer.events.find(
        (e) => e.kind === 'span-open' && e.name === 'tool.submit_final_answer',
    );
    assert.equal(sfaOpen, undefined);
    // Final event yielded with the empty-citation draft.
    const finalEvent = events.find((e) => e.type === 'final');
    assert.ok(finalEvent);
});

test('supervisor: [claim:N] markers are substituted with readable labels in the final event (Q5 Part B)', async () => {
    // End-to-end pin: the substitution helper is wired into the final
    // event the supervisor yields. Test harness uses retriever=null,
    // so citation_finder short-circuits and the FHIR cite from
    // submit_draft is the only entry — marker [claim:1] is therefore
    // substituted with `*(MedicationRequest/med-1)*` (fhir labelling).
    // The point of the test is that the wiring runs at all and the
    // citations[] array is preserved verbatim on the wire; per-label
    // semantics are pinned by the marker-substitution unit tests.
    const h = buildHarness();
    h.anthropic.messages.setScript([
        toolUseResponse('submit_draft', {
            answer: 'Patient is on metformin. Recommended A1c goal is below 7% [claim:1].',
            confidence: 'high',
            citations: [
                {
                    resource_type: 'MedicationRequest',
                    resource_id: 'med-1',
                    claim: 'patient is on metformin',
                    source_type: 'fhir',
                },
            ],
        }),
    ]);
    void textResponse; // imported for the broader script utilities; not used here.

    const events: OrchestratorEvent[] = [];
    for await (const ev of h.supervisor.chat({
        conversationId: conversationId('conv-supervisor-q5b'),
        userId: userId('user-A'),
        userToken: 'tok',
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        userMessage: 'A1c goal?',
    })) {
        events.push(ev);
    }

    const finalEvent = events.find((e) => e.type === 'final');
    assert.ok(finalEvent);
    if (finalEvent && finalEvent.type === 'final') {
        const text = finalEvent.answer.answer;
        assert.ok(!text.includes('[claim:1]'),
            `[claim:1] token must be replaced; got=${text}`);
        // Wiring assertion: the substitution emits ` *(...)*` markdown
        // for the marker. Specific label depends on which citation
        // resolves — pinned in marker-substitution.test.ts.
        assert.match(text, /\*\([^)]+\)\*/,
            'final answer should contain at least one *(...)* substituted label');
        // citations[] is preserved on the wire — substitution is a
        // pure prose transform, never a citations mutation.
        assert.equal(finalEvent.answer.citations.length, 1,
            'citations[] must remain populated for chip rendering');
        assert.equal(finalEvent.answer.citations[0]!.resourceId, 'med-1');
    }
});
