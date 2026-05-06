/**
 * DefaultOrchestrator unit tests — covers conversation-state mismatch
 * rejection, the briefing system-prompt invariants (specialty +
 * appointment reason are interpolated), and the end-to-end happy path.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    buildOrchestrator,
    type AppointmentContextResolver,
} from '../../../src/orchestrator/agent.ts';
import { REFUSAL_INVARIANTS } from '../../../src/orchestrator/system-prompt.ts';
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
    NoOpTracer,
    submitFinalAnswerResponse,
    toolUseResponse,
} from '../../../src/fixtures/mocks/index.ts';
import { buildSubmitFinalAnswer } from '../../../src/tools/submit-final-answer.ts';
import {
    appointmentId,
    conversationId,
    patientId,
    siteId,
    userId,
} from '../../../src/types/ids.ts';

interface BuildHarnessOptions {
    appointments?: AppointmentContextResolver;
}

function buildHarness(opts: BuildHarnessOptions = {}): {
    orchestrator: ReturnType<typeof buildOrchestrator>;
    anthropic: MockAnthropic;
    conversations: MockConversationStore;
    verifier: MockVerifier;
    tokens: MockTokenSource;
    registry: MockToolRegistry;
} {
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
    const orchestrator = buildOrchestrator({
        anthropic: anthropic.messages,
        contextLoader,
        tools: registry,
        verifier,
        conversations,
        tracer: new NoOpTracer(),
        tokens,
        judgeLlm: judge,
        fhir,
        knowledge,
        ...(opts.appointments ? { appointments: opts.appointments } : {}),
    });
    return { orchestrator, anthropic, conversations, verifier, tokens, registry };
}

test('chat: rejects mismatched (userId, patientId) on existing conversation', async () => {
    const h = buildHarness();
    // Pre-seed a conversation under user A / patient X.
    await h.conversations.put({
        id: conversationId('conv-1'),
        userId: userId('user-A'),
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        messages: [],
        toolCalls: [],
        startedAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
        ttlExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    h.anthropic.messages.setScript([]);
    const events: { type: string; reason?: string }[] = [];
    for await (const ev of h.orchestrator.chat({
        conversationId: conversationId('conv-1'),
        userId: userId('user-B'), // mismatch
        userToken: 'tok',
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        userMessage: 'hi',
    })) {
        events.push(ev);
    }
    assert.equal(events.length, 1);
    assert.equal(events[0]!.type, 'stop');
    assert.match(events[0]!.reason ?? '', /forbidden:/);
});

test('chat: end-to-end happy path persists state at end of turn', async () => {
    const h = buildHarness();
    h.anthropic.messages.setScript([
        toolUseResponse('get_active_problems', {}),
        submitFinalAnswerResponse({
            answer: 'Active T2DM is on the problem list.',
            citations: [
                {
                    resource_type: 'Condition',
                    resource_id: 'cond-elena-t2dm',
                    claim: 'Active T2DM',
                },
            ],
            confidence: 'high',
        }),
    ]);
    const events: string[] = [];
    for await (const ev of h.orchestrator.chat({
        conversationId: conversationId('conv-2'),
        userId: userId('user-A'),
        userToken: 'tok',
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        userMessage: 'Tell me about active problems.',
    })) {
        events.push(ev.type);
    }
    assert.ok(events.includes('tool_call'));
    assert.equal(events[events.length - 1], 'final');
    const persisted = await h.conversations.get(conversationId('conv-2'));
    assert.ok(persisted);
    assert.ok(persisted!.toolCalls.length >= 1);
    assert.ok(persisted!.messages.some((m) => m.role === 'user' && m.content === 'Tell me about active problems.'));
});

test('chat: system-prompt sent to Anthropic embeds all 6 refusal invariants', async () => {
    const h = buildHarness();
    h.anthropic.messages.setScript([
        submitFinalAnswerResponse({
            answer: 'ok',
            citations: [{ resource_type: 'Observation', resource_id: 'obs-elena-a1c-1', claim: 'x', field: 'valueQuantity.value' }],
            confidence: 'high',
        }),
    ]);
    for await (const _ev of h.orchestrator.chat({
        conversationId: conversationId('conv-3'),
        userId: userId('user-A'),
        userToken: 'tok',
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        userMessage: 'go',
    })) {
        void _ev;
    }
    const firstCall = h.anthropic.messages.calls[0];
    assert.ok(firstCall);
    const sys = typeof firstCall.system === 'string' ? firstCall.system : JSON.stringify(firstCall.system);
    for (const inv of REFUSAL_INVARIANTS) {
        assert.match(sys, inv.match, `system prompt missing ${inv.id}`);
    }
});

test('briefing: includes practitioner specialty + appointment reason in system prompt', async () => {
    const appointments: AppointmentContextResolver = {
        async resolve() {
            return {
                reasonCode: { system: 'http://snomed.info/sct', code: '44054006', display: 'Diabetes mellitus type 2' },
                practitionerSpecialty: 'Endocrinology',
                practitionerName: 'Okonkwo',
            };
        },
    };
    const h = buildHarness({ appointments });
    h.anthropic.messages.setScript([
        {
            content: [
                {
                    type: 'text',
                    text: JSON.stringify({
                        answer: 'A1C is 7.1.',
                        citations: [
                            { resource_type: 'Observation', resource_id: 'obs-elena-a1c-1', claim: 'A1C is 7.1' },
                        ],
                        confidence: 'high',
                    }),
                },
            ],
            stop_reason: 'end_turn',
        },
    ]);
    const final = await h.orchestrator.briefing({
        userId: userId('user-A'),
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        appointmentId: appointmentId('appt-1'),
        userToken: 'tok',
    });
    assert.equal(final.confidence, 'high');
    const sys = typeof h.anthropic.messages.calls[0]!.system === 'string'
        ? h.anthropic.messages.calls[0]!.system
        : JSON.stringify(h.anthropic.messages.calls[0]!.system);
    assert.match(sys, /You are briefing Dr\. Okonkwo, Endocrinology\./);
    assert.match(sys, /Reason for visit: Diabetes mellitus type 2/);
});

test('briefing: with no userToken mints a system token via TokenSource', async () => {
    const h = buildHarness();
    h.anthropic.messages.setScript([
        {
            content: [
                {
                    type: 'text',
                    text: JSON.stringify({
                        answer: 'Established patient, see chart.',
                        citations: [
                            { resource_type: 'Observation', resource_id: 'obs-elena-a1c-1', claim: 'A1C present' },
                        ],
                        confidence: 'medium',
                    }),
                },
            ],
            stop_reason: 'end_turn',
        },
    ]);
    const final = await h.orchestrator.briefing({
        userId: userId('user-A'),
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        appointmentId: appointmentId('appt-1'),
    });
    assert.equal(final.confidence, 'medium');
});

test('briefing: failed citations dropped silently with hidden-count footer', async () => {
    const h = buildHarness();
    h.verifier.setVerdict('Observation/obs-bad', false);
    h.verifier.setVerdict('Observation/obs-elena-a1c-1', true);
    h.anthropic.messages.setScript([
        {
            content: [
                {
                    type: 'text',
                    text: JSON.stringify({
                        answer: 'Mixed claims.',
                        citations: [
                            { resource_type: 'Observation', resource_id: 'obs-bad', claim: 'bad' },
                            { resource_type: 'Observation', resource_id: 'obs-elena-a1c-1', claim: 'good' },
                        ],
                        confidence: 'high',
                    }),
                },
            ],
            stop_reason: 'end_turn',
        },
    ]);
    const final = await h.orchestrator.briefing({
        userId: userId('user-A'),
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        appointmentId: appointmentId('appt-1'),
        userToken: 'tok',
    });
    assert.match(final.answer, /hidden — verification failed/);
    assert.equal(final.citations.length, 1);
});

test('chat: attachedDocIds are unioned into ConversationState.acceptedDocIds and persist across turns', async () => {
    const h = buildHarness();
    h.anthropic.messages.setScript([
        submitFinalAnswerResponse({
            answer: 'ok',
            citations: [{ resource_type: 'Condition', resource_id: 'cond-elena-t2dm', claim: 'x' }],
            confidence: 'high',
        }),
    ]);
    // Turn 1 — body sends two doc ids.
    for await (const _ev of h.orchestrator.chat({
        conversationId: conversationId('conv-cite'),
        userId: userId('user-A'),
        userToken: 'tok',
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        userMessage: 'first',
        attachedDocIds: ['doc-a', 'doc-b'],
    })) { /* drain */ }
    let persisted = await h.conversations.get(conversationId('conv-cite'));
    assert.ok(persisted);
    assert.deepEqual(persisted!.acceptedDocIds, ['doc-a', 'doc-b']);

    // Turn 2 — body sends a NEW doc id; must union with the prior list.
    h.anthropic.messages.setScript([
        submitFinalAnswerResponse({
            answer: 'ok2',
            citations: [{ resource_type: 'Condition', resource_id: 'cond-elena-t2dm', claim: 'x' }],
            confidence: 'high',
        }),
    ]);
    for await (const _ev of h.orchestrator.chat({
        conversationId: conversationId('conv-cite'),
        userId: userId('user-A'),
        userToken: 'tok',
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        userMessage: 'second',
        attachedDocIds: ['doc-c', 'doc-a'], // doc-a is a re-send (must dedup)
    })) { /* drain */ }
    persisted = await h.conversations.get(conversationId('conv-cite'));
    assert.deepEqual(persisted!.acceptedDocIds, ['doc-a', 'doc-b', 'doc-c']);
});

test('chat: omitting attachedDocIds preserves prior state.acceptedDocIds (recovery path)', async () => {
    const h = buildHarness();
    // Pre-seed state with one doc id from a prior turn.
    await h.conversations.put({
        id: conversationId('conv-recover'),
        userId: userId('user-A'),
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        messages: [],
        toolCalls: [],
        startedAt: new Date().toISOString(),
        lastActivityAt: new Date().toISOString(),
        ttlExpiresAt: new Date(Date.now() + 60_000).toISOString(),
        acceptedDocIds: ['doc-prior'],
    });
    h.anthropic.messages.setScript([
        submitFinalAnswerResponse({
            answer: 'ok',
            citations: [{ resource_type: 'Condition', resource_id: 'cond-elena-t2dm', claim: 'x' }],
            confidence: 'high',
        }),
    ]);
    // Turn — body sends NO attachedDocIds. The orchestrator must not erase
    // the persisted list.
    for await (const _ev of h.orchestrator.chat({
        conversationId: conversationId('conv-recover'),
        userId: userId('user-A'),
        userToken: 'tok',
        patientId: patientId('patient-elena-rivera'),
        siteId: siteId('default'),
        userMessage: 'follow-up',
    })) { /* drain */ }
    const persisted = await h.conversations.get(conversationId('conv-recover'));
    assert.deepEqual(persisted!.acceptedDocIds, ['doc-prior']);
});
