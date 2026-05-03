/**
 * Loop-runner unit tests — covers all 9 stop conditions from
 * ARCHITECTURE.md §4.11, the verification-revision path, the
 * streaming-event ordering invariants, and the 401-refresh hook.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    MAX_TOOL_ROUNDS,
    MAX_TOOL_ERRORS,
} from '../../../src/tools/loop-guard.ts';
import { runLoop } from '../../../src/orchestrator/loop-runner.ts';
import {
    MockAnthropic,
    MockToolRegistry,
    MockTokenSource,
    MockVerifier,
    submitFinalAnswerResponse,
    textResponse,
    toolUseResponse,
    type MockResponseProducer,
} from '../../../src/fixtures/mocks/index.ts';
import { UpstreamError } from '../../../src/types/errors.ts';
import type { UserAuthToken } from '../../../src/types/oauth.ts';
import type { OrchestratorEvent } from '../../../src/types/orchestrator.ts';
import type { ToolHandler, ToolRegistry } from '../../../src/types/tools.ts';
import { buildSubmitFinalAnswer } from '../../../src/tools/submit-final-answer.ts';

import { buildToolContext, emptyConversationState, ids } from './_helpers.ts';

interface DriveOptions {
    script: MockResponseProducer[];
    registry?: ToolRegistry;
    disableSoftRepetitionInjection?: boolean;
}

async function drive(opts: DriveOptions): Promise<{
    events: OrchestratorEvent[];
    state: ReturnType<typeof emptyConversationState>;
    anthropic: MockAnthropic;
}> {
    const { ctx } = await buildToolContext();
    const anthropic = new MockAnthropic(opts.script);
    const registry = opts.registry ?? new MockToolRegistry();
    const state = emptyConversationState(ids());
    const events: OrchestratorEvent[] = [];
    const runOpts: { disableSoftRepetitionInjection?: boolean } = {};
    if (opts.disableSoftRepetitionInjection !== undefined) {
        runOpts.disableSoftRepetitionInjection = opts.disableSoftRepetitionInjection;
    }
    for await (const ev of runLoop({
        state,
        toolContext: ctx,
        anthropic: anthropic.messages,
        registry,
        systemPrompt: 'TEST SYSTEM PROMPT',
        options: runOpts,
    })) {
        events.push(ev);
    }
    return { events, state, anthropic };
}

function buildRegistryWithSubmit(verifier: MockVerifier, extra: ToolHandler[] = []): ToolRegistry {
    const submit = buildSubmitFinalAnswer({
        verifier,
        judgeLlm: {
            judge: async () => ({ verdict: true, tokensUsed: 0 }),
            judgeBatch: async ({ items }) => ({
                verdicts: items.map(() => ({ verdict: true })),
                tokensUsed: 0,
            }),
        },
    });
    const registry = new MockToolRegistry();
    registry.register(submit);
    for (const h of extra) registry.register(h);
    return registry;
}

// ---------------------------------------------------------------------------
// Stop condition #1 — submit_final_answer + verifier-pass (normal terminate)
// ---------------------------------------------------------------------------
test('stop #1: submit_final_answer + verifier-pass yields final + terminates', async () => {
    const verifier = new MockVerifier();
    const registry = buildRegistryWithSubmit(verifier);
    const submitInput = {
        answer: 'A1C is 7.1.',
        citations: [{ resource_type: 'Observation', resource_id: 'obs-elena-a1c-1', claim: 'A1C is 7.1', field: 'valueQuantity.value' }],
        confidence: 'high' as const,
    };
    const { events, state } = await drive({
        script: [submitFinalAnswerResponse(submitInput)],
        registry,
    });
    const kinds = events.map((e) => e.type);
    assert.ok(kinds.includes('tool_call'));
    assert.ok(kinds.includes('tool_result'));
    assert.equal(kinds[kinds.length - 1], 'final', 'final must be the last event');
    assert.equal(state.toolCalls.length, 1);
    assert.equal(state.toolCalls[0]!.toolName, 'submit_final_answer');
});

// ---------------------------------------------------------------------------
// Stop condition #2 — verifier-fail then revise-pass (one revision allowed)
// ---------------------------------------------------------------------------
test('stop #2: verifier-fail once -> revise-pass yields final', async () => {
    const verifier = new MockVerifier();
    const registry = buildRegistryWithSubmit(verifier);
    const failed = {
        answer: 'A1C is 9.9.',
        citations: [{ resource_type: 'Observation', resource_id: 'obs-bad', claim: 'A1C is 9.9', field: 'valueQuantity.value' }],
        confidence: 'high' as const,
    };
    const passing = {
        answer: 'A1C is 7.1.',
        citations: [{ resource_type: 'Observation', resource_id: 'obs-elena-a1c-1', claim: 'A1C is 7.1', field: 'valueQuantity.value' }],
        confidence: 'high' as const,
    };
    verifier.setVerdict('Observation/obs-bad', false);
    verifier.setVerdict('Observation/obs-elena-a1c-1', true);
    const { events } = await drive({
        script: [
            submitFinalAnswerResponse(failed),
            submitFinalAnswerResponse(passing),
        ],
        registry,
    });
    // We expect exactly two tool_call events for submit_final_answer + a final.
    const submitCalls = events.filter((e) => e.type === 'tool_call' && (e as { name: string }).name === 'submit_final_answer');
    assert.equal(submitCalls.length, 2);
    assert.equal(events[events.length - 1]!.type, 'final');
});

test('stop #2: verifier-fail twice -> trimmed render with hidden-count', async () => {
    const verifier = new MockVerifier();
    const registry = buildRegistryWithSubmit(verifier);
    const failed = {
        answer: 'Both labs out of range.',
        citations: [
            { resource_type: 'Observation', resource_id: 'obs-bad', claim: 'A1C bad', field: 'valueQuantity.value' },
            { resource_type: 'Observation', resource_id: 'obs-elena-a1c-1', claim: 'good claim', field: 'valueQuantity.value' },
        ],
        confidence: 'high' as const,
    };
    verifier.setVerdict('Observation/obs-bad', false);
    verifier.setVerdict('Observation/obs-elena-a1c-1', true);
    const { events } = await drive({
        script: [
            submitFinalAnswerResponse(failed),
            submitFinalAnswerResponse(failed),
        ],
        registry,
    });
    const last = events[events.length - 1]!;
    assert.equal(last.type, 'final');
    const finalEvent = last as { type: 'final'; answer: { answer: string; citations: unknown[] } };
    assert.match(finalEvent.answer.answer, /hidden — verification failed/);
    assert.equal(finalEvent.answer.citations.length, 1);
});

// ---------------------------------------------------------------------------
// Stop condition #3 — max_tokens
// ---------------------------------------------------------------------------
test('stop #3: max_tokens emits stop event', async () => {
    const { events } = await drive({
        script: [{ content: [{ type: 'text', text: 'partial' }], stop_reason: 'max_tokens' }],
    });
    const last = events[events.length - 1]!;
    assert.equal(last.type, 'stop');
    assert.equal((last as { reason: string }).reason, 'max_tokens');
});

// ---------------------------------------------------------------------------
// Stop condition #4 — iteration cap (MAX_TOOL_ROUNDS exceeded)
// ---------------------------------------------------------------------------
test('stop #4: iteration_cap fires once MAX_TOOL_ROUNDS exceeded', async () => {
    // Issue MAX_TOOL_ROUNDS + 1 distinct tool calls.
    const script: MockResponseProducer[] = [];
    for (let i = 0; i <= MAX_TOOL_ROUNDS; i += 1) {
        script.push(toolUseResponse('get_active_problems', { i }));
    }
    const { events } = await drive({ script });
    const stop = events.find((e) => e.type === 'stop');
    assert.ok(stop);
    assert.equal((stop as { reason: string }).reason, 'iteration_cap');
});

// ---------------------------------------------------------------------------
// Stop condition #5 — tool error budget
// ---------------------------------------------------------------------------
test('stop #5: tool_error_budget fires after MAX_TOOL_ERRORS errored calls', async () => {
    // Build a registry whose tool always errors.
    const erroringTool: ToolHandler = {
        definition: { name: 'always_errors', description: '', input_schema: { type: 'object' } },
        execute: async () => ({ status: 'error', error: 'simulated' }),
    };
    const registry = new MockToolRegistry();
    registry.register(erroringTool);

    const script: MockResponseProducer[] = [];
    for (let i = 0; i <= MAX_TOOL_ERRORS; i += 1) {
        script.push(toolUseResponse('always_errors', { i }));
    }
    const { events } = await drive({ script, registry });
    const stop = events.find((e) => e.type === 'stop');
    assert.ok(stop);
    assert.equal((stop as { reason: string }).reason, 'tool_error_budget');
});

// ---------------------------------------------------------------------------
// Stop condition #6 — soft repetition (continues after warning)
// ---------------------------------------------------------------------------
test('stop #6: repetition_soft injects a soft warning and continues', async () => {
    const verifier = new MockVerifier();
    const registry = buildRegistryWithSubmit(verifier);
    const submitInput = {
        answer: 'done',
        citations: [{ resource_type: 'Observation', resource_id: 'obs-elena-a1c-1', claim: 'value', field: 'valueQuantity.value' }],
        confidence: 'low' as const,
    };
    const { events } = await drive({
        script: [
            toolUseResponse('get_active_problems', {}),
            toolUseResponse('get_active_problems', {}),
            submitFinalAnswerResponse(submitInput),
        ],
        registry,
    });
    // The loop should NOT terminate on the 2nd identical call — it should
    // continue and reach the submit_final_answer.
    const last = events[events.length - 1]!;
    assert.equal(last.type, 'final');
});

// ---------------------------------------------------------------------------
// Stop condition #7 — hard repetition
// ---------------------------------------------------------------------------
test('stop #7: repetition_hard fires on third identical call', async () => {
    const { events } = await drive({
        script: [
            toolUseResponse('get_active_problems', {}),
            toolUseResponse('get_active_problems', {}),
            toolUseResponse('get_active_problems', {}),
        ],
    });
    const stop = events.find((e) => e.type === 'stop');
    assert.ok(stop);
    assert.equal((stop as { reason: string }).reason, 'repetition_hard');
});

// ---------------------------------------------------------------------------
// Stop condition #8 — cycle (A,B,A,B with same args)
// ---------------------------------------------------------------------------
test('stop #8: cycle detected on A,B,A,B pattern', async () => {
    const { events } = await drive({
        script: [
            toolUseResponse('get_active_problems', {}),
            toolUseResponse('get_recent_labs', { since: 'x' }),
            toolUseResponse('get_active_problems', {}),
            toolUseResponse('get_recent_labs', { since: 'x' }),
        ],
    });
    const stop = events.find((e) => e.type === 'stop');
    assert.ok(stop);
    assert.equal((stop as { reason: string }).reason, 'cycle');
});

// ---------------------------------------------------------------------------
// Stop condition #9 — end_turn without submit_final_answer
// ---------------------------------------------------------------------------
test('stop #9 (post-Option-B): single end_turn without SFA triggers a revision round, second skip refuses', async () => {
    // Per case study verification requirement, raw LLM text must NEVER
    // reach the user. The orchestrator now nudges the model once with a
    // reminder; if it still skips submit_final_answer, we surface a
    // refusal-shaped final (citations:[], with a refusals[] entry)
    // INSTEAD of the plain text.
    const { events } = await drive({
        script: [
            textResponse('I think the answer is 42.', 'end_turn'),       // first skip → revision round
            textResponse('Still skipping the tool.', 'end_turn'),         // second skip → refusal
        ],
    });
    const last = events[events.length - 1]!;
    assert.equal(last.type, 'stop');
    assert.equal((last as { reason: string }).reason, 'end_turn_without_submit_after_revision');
    const finalEvt = events.find((e) => e.type === 'final');
    assert.ok(finalEvt);
    const ans = (finalEvt as { type: 'final'; answer: { answer: string; citations: unknown[]; refusals?: unknown[] } }).answer;
    // Refusal text, NOT the LLM's raw "I think the answer is 42." or "Still skipping..."
    assert.ok(ans.answer.toLowerCase().includes('verification'));
    assert.equal(ans.citations.length, 0);
    assert.ok(Array.isArray(ans.refusals) && ans.refusals.length > 0,
        'refusals[] should mark agent_skipped_submit_final_answer_after_revision');
});

// ---------------------------------------------------------------------------
// Streaming-event ordering invariants
// ---------------------------------------------------------------------------
test('streaming-order: single tool then submit -> tool_call,tool_result,...,final', async () => {
    const verifier = new MockVerifier();
    const registry = buildRegistryWithSubmit(verifier);
    const { events } = await drive({
        script: [
            toolUseResponse('get_active_problems', {}),
            submitFinalAnswerResponse({
                answer: 'ok',
                citations: [{ resource_type: 'Observation', resource_id: 'obs-elena-a1c-1', claim: 'x', field: 'valueQuantity.value' }],
                confidence: 'high' as const,
            }),
        ],
        registry,
    });
    const kinds = events.map((e) => e.type);
    // tool_call must precede its tool_result.
    const firstToolCall = kinds.indexOf('tool_call');
    const firstToolResult = kinds.indexOf('tool_result');
    assert.ok(firstToolCall < firstToolResult, 'tool_call must precede tool_result');
    // final is the last non-stop event; no stop event in this success flow.
    assert.equal(kinds[kinds.length - 1], 'final');
    assert.ok(!kinds.includes('stop'));
});

test('streaming-order: multi-tool flow preserves call/result interleaving', async () => {
    const verifier = new MockVerifier();
    const registry = buildRegistryWithSubmit(verifier);
    const { events } = await drive({
        script: [
            toolUseResponse('get_active_problems', {}),
            toolUseResponse('get_recent_labs', { since: '2024-01-01' }),
            submitFinalAnswerResponse({
                answer: 'ok',
                citations: [{ resource_type: 'Observation', resource_id: 'obs-elena-a1c-1', claim: 'x', field: 'valueQuantity.value' }],
                confidence: 'high' as const,
            }),
        ],
        registry,
    });
    // Walk through events; every tool_call is immediately followed by a
    // tool_result of the same name.
    for (let i = 0; i < events.length - 1; i += 1) {
        const ev = events[i]!;
        if (ev.type === 'tool_call') {
            const next = events[i + 1]!;
            assert.equal(next.type, 'tool_result');
            assert.equal((next as { name: string }).name, ev.name);
        }
    }
});

test('streaming-order (post-Option-B): no-tool answer triggers revision round; tokens still stream', async () => {
    // First end_turn now triggers a revision round (no immediate final).
    // Second end_turn yields the refusal final + stop.
    const { events } = await drive({
        script: [
            textResponse('Direct answer with no tools.'),
            textResponse('Still no tool.'),
        ],
    });
    const tokenIdx = events.findIndex((e) => e.type === 'token');
    const finalIdx = events.findIndex((e) => e.type === 'final');
    const stopIdx = events.findIndex((e) => e.type === 'stop');
    assert.ok(tokenIdx >= 0);
    assert.ok(finalIdx > tokenIdx);
    assert.ok(stopIdx > finalIdx, 'stop must follow final');
});

// ---------------------------------------------------------------------------
// Token-refresh tests
// ---------------------------------------------------------------------------
test('token-refresh: 401 once -> refresh + retry succeeds', async () => {
    let callCount = 0;
    const flakyTool: ToolHandler = {
        definition: { name: 'flaky', description: '', input_schema: { type: 'object' } },
        execute: async () => {
            callCount += 1;
            if (callCount === 1) throw new UpstreamError('mock 401 unauthorized');
            return { status: 'ok', data: { ok: true } };
        },
    };
    const verifier = new MockVerifier();
    const registry = buildRegistryWithSubmit(verifier, [flakyTool]);
    const { ctx } = await buildToolContext();
    const tokenSource = new MockTokenSource();
    const state = emptyConversationState(ids());
    const anthropic = new MockAnthropic([
        toolUseResponse('flaky', {}),
        submitFinalAnswerResponse({
            answer: 'done',
            citations: [{ resource_type: 'Observation', resource_id: 'obs-elena-a1c-1', claim: 'x', field: 'valueQuantity.value' }],
            confidence: 'high' as const,
        }),
    ]);
    let userToken: UserAuthToken = {
        access_token: 'tok',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        scopes: [],
        userId: ctx.userId,
        patientId: ctx.patientId,
    };
    const events: OrchestratorEvent[] = [];
    for await (const ev of runLoop({
        state,
        toolContext: ctx,
        anthropic: anthropic.messages,
        registry,
        systemPrompt: 'TEST',
        tokenRefresh: {
            tokens: tokenSource,
            getCurrentToken: () => userToken,
            applyRefreshedToken: (t) => {
                userToken = t;
            },
        },
    })) {
        events.push(ev);
    }
    assert.equal(tokenSource.refreshCalls.length, 1, 'should have refreshed exactly once');
    assert.equal(callCount, 2, 'flaky tool should be invoked twice (one fail + one retry)');
    assert.equal(events[events.length - 1]!.type, 'final');
});

test('token-refresh: 401 twice -> propagates as tool error after one retry', async () => {
    let callCount = 0;
    const flakyTool: ToolHandler = {
        definition: { name: 'flaky', description: '', input_schema: { type: 'object' } },
        execute: async () => {
            callCount += 1;
            throw new UpstreamError('mock 401 unauthorized');
        },
    };
    const verifier = new MockVerifier();
    const registry = buildRegistryWithSubmit(verifier, [flakyTool]);
    const { ctx } = await buildToolContext();
    const tokenSource = new MockTokenSource();
    const state = emptyConversationState(ids());
    const anthropic = new MockAnthropic([
        toolUseResponse('flaky', {}),
        toolUseResponse('flaky', { i: 2 }),
        toolUseResponse('flaky', { i: 3 }),
        toolUseResponse('flaky', { i: 4 }),
    ]);
    let userToken: UserAuthToken = {
        access_token: 'tok',
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        scopes: [],
        userId: ctx.userId,
        patientId: ctx.patientId,
    };
    const events: OrchestratorEvent[] = [];
    for await (const ev of runLoop({
        state,
        toolContext: ctx,
        anthropic: anthropic.messages,
        registry,
        systemPrompt: 'TEST',
        tokenRefresh: {
            tokens: tokenSource,
            getCurrentToken: () => userToken,
            applyRefreshedToken: (t) => {
                userToken = t;
            },
        },
    })) {
        events.push(ev);
    }
    // Each tool dispatch attempts one refresh+retry on 401, so we expect
    // 1 refresh attempt per tool_use round (4 rounds → 4 refreshes).
    // The loop terminates via tool_error_budget once errored count
    // exceeds MAX_TOOL_ERRORS.
    const stop = events.find((e) => e.type === 'stop');
    assert.ok(stop);
    assert.equal((stop as { reason: string }).reason, 'tool_error_budget');
    assert.ok(tokenSource.refreshCalls.length >= 1);
    assert.ok(callCount >= 2, 'flaky tool must be retried at least once');
});
