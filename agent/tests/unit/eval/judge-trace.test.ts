/**
 * HaikuJudgeLlm tracer pass-through.
 *
 * Pin: when the judge LLM is wired with a tracer, every call records a
 * generation whose OUTPUT payload includes the verdict and reasoning.
 * Without these fields a debugger looking at a `<unverified>` chip in
 * Langfuse can see the call happened but not WHY the judge rejected
 * the claim — which is exactly the gap the user reported.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { HaikuJudgeLlm } from '../../../src/eval/judge.ts';
import { MockTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';

/** Minimal Anthropic-shaped fake. The judge instantiates a real
 *  `new Anthropic()` in its constructor, so we monkey-patch the
 *  `messages.create` method on the resulting client to short-circuit
 *  the network call. */
function fakeMessagesCreate(verdict: boolean, reasoning: string) {
    return async () => ({
        content: [{ type: 'text', text: JSON.stringify({ verdict, reasoning }) }],
        usage: { input_tokens: 100, output_tokens: 50 },
        stop_reason: 'end_turn',
    });
}

test('judge: recordGeneration output carries verdict + reasoning (single call)', async () => {
    const tracer = new MockTracer();
    const judge = new HaikuJudgeLlm({ apiKey: 'sk-test', tracer });
    // Replace the SDK client's create method with a deterministic fake.
    (judge as unknown as { client: { messages: { create: () => unknown } } }).client.messages.create =
        fakeMessagesCreate(false, 'The cited Observation is categorized as vital-signs, not laboratory, so the claim that this is a lab result is unsupported.');

    await tracer.trace('t', async () => judge.judge({ prompt: 'verify the claim', resources: [{ resourceType: 'Observation' }] }));

    const gen = tracer.generations.find((g) => g.name === 'judge');
    assert.ok(gen, 'judge generation must be recorded');
    const output = gen.output as { kind?: string; verdict?: boolean; reasoning?: string };
    assert.equal(output.kind, 'judge');
    assert.equal(output.verdict, false);
    assert.match(output.reasoning ?? '', /vital-signs/,
        'reasoning text must reach the generation output payload');
});

test('judge: recordGeneration output carries the per-item verdict array (batch call)', async () => {
    const tracer = new MockTracer();
    const judge = new HaikuJudgeLlm({ apiKey: 'sk-test', tracer });
    // Batch path: items.length=2 forces the array-prompt branch (length=1 defers
    // to the single-call path).
    (judge as unknown as { client: { messages: { create: () => unknown } } }).client.messages.create =
        async () => ({
            content: [{
                type: 'text',
                text: JSON.stringify([
                    { verdict: true, reasoning: 'The MedicationRequest matches the cited medication.' },
                    { verdict: false, reasoning: 'The Observation\'s coded display does not match the claim.' },
                ]),
            }],
            usage: { input_tokens: 200, output_tokens: 80 },
            stop_reason: 'end_turn',
        });

    await tracer.trace('t', async () => judge.judgeBatch({
        items: [
            { prompt: 'verify A', resources: [{ resourceType: 'MedicationRequest' }] },
            { prompt: 'verify B', resources: [{ resourceType: 'Observation' }] },
        ],
    }));

    const gen = tracer.generations.find((g) => g.name === 'judge-batch');
    assert.ok(gen, 'judge-batch generation must be recorded');
    const output = gen.output as { kind?: string; verdicts?: Array<{ verdict: boolean; reasoning?: string }> };
    assert.equal(output.kind, 'judge-batch');
    assert.ok(Array.isArray(output.verdicts), 'verdicts array must be present');
    assert.equal(output.verdicts!.length, 2);
    assert.equal(output.verdicts![0]!.verdict, true);
    assert.equal(output.verdicts![1]!.verdict, false);
    assert.match(output.verdicts![1]!.reasoning ?? '', /coded display/,
        'per-item reasoning must reach Langfuse');
});

test('judge: system prompt forbids PHI and requires thorough reasoning', () => {
    // Static check: the DEFAULT_SYSTEM_PROMPT must contain the explicit
    // PHI-exclusion rules and the "thorough" reasoning directive. The
    // user reported that prior reasoning was too short to debug; the
    // prompt is the only place that controls the LLM's verbosity here.
    const judge = new HaikuJudgeLlm({ apiKey: 'sk-test' });
    const sys = (judge as unknown as { systemPrompt: string }).systemPrompt;
    assert.match(sys, /thorough/i,
        'system prompt must require thorough reasoning');
    assert.match(sys, /PHI|patient-identifying/i,
        'system prompt must explicitly forbid PHI in reasoning');
    assert.match(sys, /no names/i,
        'system prompt must call out name exclusion specifically');
    assert.match(sys, /MRN/,
        'system prompt must call out MRN exclusion');
});
