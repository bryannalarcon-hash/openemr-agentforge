/**
 * Integration test that mirrors what the user sees in the Langfuse dashboard:
 * runs a multi-round mock LLM through `runLoop` with a real MockTracer wired
 * in, then asserts the recorded span + generation tree matches the expected
 * shape — no duplicate root span, each round's generation + tool spans
 * grouped under one `orchestrator.turn` span.
 *
 * This complements the synthetic MockTracer.span/startSpan tests by
 * exercising the actual orchestrator code path that emits the spans.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { runLoop } from '../../../src/orchestrator/loop-runner.ts';
import {
    MockAnthropic,
    MockToolRegistry,
    MockVerifier,
    submitFinalAnswerResponse,
    toolUseResponse,
    type MockResponseProducer,
} from '../../../src/fixtures/mocks/index.ts';
import { MockTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';
import { buildSubmitFinalAnswer } from '../../../src/tools/submit-final-answer.ts';
import type { OrchestratorEvent } from '../../../src/types/orchestrator.ts';
import type { ToolRegistry } from '../../../src/types/tools.ts';
import type { AnthropicMessages, AnthropicMessage, AnthropicCreateParams } from '../../../src/observability/llm-middleware.ts';

import { buildToolContext, emptyConversationState, ids } from './_helpers.ts';

/**
 * Pass-through wrapper. Production no longer auto-records on
 * `messages.create`; recording is the orchestrator's responsibility via
 * `tracer.generationFrame(...)` so tool spans nest under the generation.
 * This wrapper exists only so the test can reuse `MockAnthropic` while
 * matching the real `AnthropicMessages` shape.
 */
function tracingMockAnthropic(
    inner: AnthropicMessages,
    _tracer: MockTracer,
): AnthropicMessages {
    return {
        async create(params: AnthropicCreateParams): Promise<AnthropicMessage> {
            return inner.create(params);
        },
    };
}

function buildRegistry(verifier: MockVerifier): ToolRegistry {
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
    const reg = new MockToolRegistry();
    reg.register(submit);
    return reg;
}

async function driveWithTracer(
    script: MockResponseProducer[],
    registry: ToolRegistry,
    tracer: MockTracer,
): Promise<{ events: OrchestratorEvent[] }> {
    const { ctx } = await buildToolContext();
    const anthropic = new MockAnthropic(script);
    const traced = tracingMockAnthropic(anthropic.messages, tracer);
    const state = emptyConversationState(ids());
    const events: OrchestratorEvent[] = [];

    // Wrap the whole run in tracer.trace, the same way the http middleware
    // does in production. This is what makes "the trace" the top-level
    // entity Langfuse renders.
    await tracer.trace('http.POST /chat', async () => {
        for await (const ev of runLoop({
            state,
            toolContext: ctx,
            anthropic: traced,
            registry,
            systemPrompt: 'TEST',
            tracer,
        })) {
            events.push(ev);
        }
    });

    return { events };
}

// ---------------------------------------------------------------------------
// Test 1: single-round trace — generation owns the tool dispatch.
// ---------------------------------------------------------------------------

test('trace shape: tool dispatched by an LLM call nests UNDER the generation', async () => {
    const verifier = new MockVerifier();
    const registry = buildRegistry(verifier);
    const tracer = new MockTracer();

    await driveWithTracer(
        [
            submitFinalAnswerResponse({
                answer: 'A1C is 7.1.',
                citations: [{
                    resource_type: 'Observation',
                    resource_id: 'obs-elena-a1c-1',
                    claim: 'A1C is 7.1',
                    field: 'valueQuantity.value',
                }],
                confidence: 'high' as const,
            }),
        ],
        registry,
        tracer,
    );

    // ---- Regression guard: trace name is never duplicated as a direct child. ----
    const httpNamed = tracer.spans.filter((s) => s.name === 'http.POST /chat');
    assert.equal(httpNamed.length, 1,
        'no same-named root span (would render as http.POST nested under http.POST)');

    // ---- Per-round grouping intact. ----
    const turnSpans = tracer.spans.filter((s) => s.name === 'orchestrator.turn');
    assert.equal(turnSpans.length, 1);
    assert.equal(turnSpans[0]!.parentName, 'http.POST /chat');

    // ---- Bug 3 assertion: the LLM generation OWNS the tool calls. ----
    const generation = tracer.generations.find((g) => g.name === 'llm-call');
    assert.ok(generation, 'orchestrator generation missing');
    assert.equal(generation!.parentName, 'orchestrator.turn',
        'generation itself nests under orchestrator.turn');
    assert.equal(generation!.isFrame, true,
        'generation must be opened as a frame so tool spans can nest under it');

    // The submit_final_answer tool span should be a child of the GENERATION,
    // not a sibling of it under orchestrator.turn.
    const submitTool = tracer.spans.find((s) => s.name === 'tool.submit_final_answer');
    assert.ok(submitTool);
    assert.equal(submitTool!.parentName, 'llm-call',
        'tool span must nest under the generation (llm-call) that emitted it, ' +
        'not be a sibling under orchestrator.turn');
});

// ---------------------------------------------------------------------------
// Test 2: a two-round run — each round's generation owns its own tools.
// ---------------------------------------------------------------------------

test('trace shape: two rounds — each generation owns its own tool dispatches', async () => {
    const verifier = new MockVerifier();
    const registry = buildRegistry(verifier);
    const tracer = new MockTracer();

    await driveWithTracer(
        [
            // Round 0: model emits a tool_use for get_recent_labs.
            toolUseResponse('get_recent_labs', { patient_id: 'pat-123', days: 90 }),
            // Round 1: model submits the final answer.
            submitFinalAnswerResponse({
                answer: 'A1C is 7.1, trending up.',
                citations: [{
                    resource_type: 'Observation',
                    resource_id: 'obs-elena-a1c-1',
                    claim: 'A1C is 7.1',
                    field: 'valueQuantity.value',
                }],
                confidence: 'high' as const,
            }),
        ],
        registry,
        tracer,
    );

    assert.equal(tracer.spans.filter((s) => s.name === 'http.POST /chat').length, 1);

    const turnSpans = tracer.spans.filter((s) => s.name === 'orchestrator.turn');
    assert.equal(turnSpans.length, 2);
    for (const s of turnSpans) {
        assert.equal(s.parentName, 'http.POST /chat');
    }

    // Each round's generation nests under its own orchestrator.turn AND was
    // opened as a frame so tool spans nest under it.
    const llmGenerations = tracer.generations.filter((g) => g.name === 'llm-call');
    assert.equal(llmGenerations.length, 2);
    for (const g of llmGenerations) {
        assert.equal(g.parentName, 'orchestrator.turn');
        assert.equal(g.isFrame, true);
    }

    // Tool spans must nest under the generation, not under orchestrator.turn.
    const toolSpans = tracer.spans.filter((s) => s.name.startsWith('tool.'));
    assert.ok(toolSpans.length >= 2,
        'expected at least 2 tool spans (get_recent_labs + submit_final_answer)');
    for (const s of toolSpans) {
        assert.equal(s.parentName, 'llm-call',
            `${s.name} must nest under the generation, not ${s.parentName}`);
    }
});

// ---------------------------------------------------------------------------
// Test 3: bug-1 regression guard — even without orchestrator.turn fix
// landing, we should never see two same-named children at the trace root.
// ---------------------------------------------------------------------------

test('trace shape: trace name is never duplicated as a direct child span', async () => {
    const tracer = new MockTracer();
    await tracer.trace('http.POST /chat', async () => {
        await tracer.span('orchestrator.turn', async () => {
            // simulate work
        });
    });
    const directChildrenOfTrace = tracer.spans.filter((s) => s.parentName === 'http.POST /chat');
    assert.ok(
        !directChildrenOfTrace.some((s) => s.name === 'http.POST /chat'),
        'a span with the same name as the trace must NEVER appear as a direct child — ' +
        'that produces the "http.POST nested under http.POST" double-wrap',
    );
});
