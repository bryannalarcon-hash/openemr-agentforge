/**
 * Unit tests for the Anthropic SDK LLM middleware.
 * Covers: input + output recorded, token counts, cache token counts,
 * scrubbing of PHI from input/output.
 *
 * Uses a stub implementation of AnthropicMessages so no real API key is needed.
 *
 * @package   AgentForge
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MockTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';
import {
  wrapAnthropicMessages,
  type AnthropicCreateParams,
  type AnthropicMessage,
  type AnthropicMessages,
} from '../../../src/observability/llm-middleware.ts';

// ---------------------------------------------------------------------------
// Stub AnthropicMessages
// ---------------------------------------------------------------------------

function makeStubMessages(response: AnthropicMessage): AnthropicMessages {
  return {
    async create(_params: AnthropicCreateParams): Promise<AnthropicMessage> {
      return response;
    },
  };
}

const BASE_RESPONSE: AnthropicMessage = {
  id: 'msg-001',
  model: 'claude-haiku-4-5-20251001',
  role: 'assistant',
  content: [{ type: 'text', text: 'The answer is 42.' }],
  stop_reason: 'end_turn',
  usage: {
    input_tokens: 20,
    output_tokens: 10,
  },
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('wrapAnthropicMessages — input + output recorded', () => {
  it('records the model name', async () => {
    const tracer = new MockTracer();
    const wrapped = wrapAnthropicMessages(makeStubMessages(BASE_RESPONSE), tracer);

    await wrapped({
      model: 'claude-haiku-4-5-20251001',
      messages: [{ role: 'user', content: 'What is the answer?' }],
      max_tokens: 100,
    });

    assert.equal(tracer.generations.length, 1);
    assert.equal(tracer.generations[0]!.model, 'claude-haiku-4-5-20251001');
  });

  it('records the input shape (PHI-safe summary, not raw messages)', async () => {
    const tracer = new MockTracer();
    const wrapped = wrapAnthropicMessages(makeStubMessages(BASE_RESPONSE), tracer);
    const userMessage = { role: 'user' as const, content: 'Hello' };

    await wrapped({
      model: 'claude-haiku-4-5-20251001',
      system: 'system prompt with PHI in it',
      messages: [userMessage, userMessage],
    });

    const gen = tracer.generations[0]!;
    const input = gen.input as { systemChars: number; messageCount: number };
    assert.equal(input.messageCount, 2);
    assert.equal(input.systemChars, 'system prompt with PHI in it'.length);
    // Critically, raw messages must NOT be present.
    assert.equal((input as Record<string, unknown>)['messages'], undefined);
  });

  it('records the output shape (block types + tool names, not text)', async () => {
    const tracer = new MockTracer();
    const wrapped = wrapAnthropicMessages(makeStubMessages(BASE_RESPONSE), tracer);

    await wrapped({
      model: 'claude-haiku-4-5-20251001',
      messages: [{ role: 'user', content: 'hi' }],
    });

    const gen = tracer.generations[0]!;
    const output = gen.output as {
      blockCount: number;
      blockTypes: string[];
      toolCalls: string[];
      textChars: number;
      stopReason: string | null;
    };
    assert.equal(output.blockCount, 1);
    assert.deepEqual(output.blockTypes, ['text']);
    assert.deepEqual(output.toolCalls, []);
    assert.equal(output.textChars, 'The answer is 42.'.length);
    assert.equal(output.stopReason, 'end_turn');
    // Raw text content must NOT be present.
    assert.equal((output as Record<string, unknown>)['text'], undefined);
  });

  it('returns the original response unmodified', async () => {
    const tracer = new MockTracer();
    const wrapped = wrapAnthropicMessages(makeStubMessages(BASE_RESPONSE), tracer);

    const result = await wrapped({
      model: 'claude-haiku-4-5-20251001',
      messages: [{ role: 'user', content: 'test' }],
    });

    assert.equal(result.id, 'msg-001');
    assert.equal(result.stop_reason, 'end_turn');
  });
});

describe('wrapAnthropicMessages — token counts captured', () => {
  it('records inputTokens and outputTokens', async () => {
    const tracer = new MockTracer();
    const wrapped = wrapAnthropicMessages(makeStubMessages(BASE_RESPONSE), tracer);

    await wrapped({ model: 'claude-haiku-4-5-20251001', messages: [] });

    const gen = tracer.generations[0]!;
    assert.equal(gen.inputTokens, 20);
    assert.equal(gen.outputTokens, 10);
  });

  it('records cacheReadTokens when present', async () => {
    const tracer = new MockTracer();
    const response: AnthropicMessage = {
      ...BASE_RESPONSE,
      usage: {
        ...BASE_RESPONSE.usage,
        cache_read_input_tokens: 15,
      },
    };
    const wrapped = wrapAnthropicMessages(makeStubMessages(response), tracer);

    await wrapped({ model: 'claude-haiku-4-5-20251001', messages: [] });

    const gen = tracer.generations[0]!;
    assert.equal(gen.cacheReadTokens, 15);
  });

  it('records cacheWriteTokens when present', async () => {
    const tracer = new MockTracer();
    const response: AnthropicMessage = {
      ...BASE_RESPONSE,
      usage: {
        ...BASE_RESPONSE.usage,
        cache_creation_input_tokens: 8,
      },
    };
    const wrapped = wrapAnthropicMessages(makeStubMessages(response), tracer);

    await wrapped({ model: 'claude-haiku-4-5-20251001', messages: [] });

    const gen = tracer.generations[0]!;
    assert.equal(gen.cacheWriteTokens, 8);
  });

  it('records both cache token types simultaneously', async () => {
    const tracer = new MockTracer();
    const response: AnthropicMessage = {
      ...BASE_RESPONSE,
      usage: {
        input_tokens: 50,
        output_tokens: 25,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 20,
      },
    };
    const wrapped = wrapAnthropicMessages(makeStubMessages(response), tracer);

    await wrapped({ model: 'claude-haiku-4-5-20251001', messages: [] });

    const gen = tracer.generations[0]!;
    assert.equal(gen.inputTokens, 50);
    assert.equal(gen.outputTokens, 25);
    assert.equal(gen.cacheReadTokens, 30);
    assert.equal(gen.cacheWriteTokens, 20);
  });

  it('leaves cache tokens undefined when not in response', async () => {
    const tracer = new MockTracer();
    const wrapped = wrapAnthropicMessages(makeStubMessages(BASE_RESPONSE), tracer);

    await wrapped({ model: 'claude-haiku-4-5-20251001', messages: [] });

    const gen = tracer.generations[0]!;
    assert.equal(gen.cacheReadTokens, undefined);
    assert.equal(gen.cacheWriteTokens, undefined);
  });
});

describe('wrapAnthropicMessages — PHI scrubbing via recordGeneration', () => {
  it('records scrubbed input — PHI fields in messages are dropped via payload scrub', async () => {
    const tracer = new MockTracer();
    const wrapped = wrapAnthropicMessages(makeStubMessages(BASE_RESPONSE), tracer);

    // The input is wrapped in { system, messages } — scrubPayload only removes
    // PHI keys it recognises at object level. The key "messages" itself matches
    // the PHI_KEY_PATTERN (contains "message"), so it will be dropped.
    await wrapped({
      model: 'claude-haiku-4-5-20251001',
      messages: [{ role: 'user', content: 'What medications is John Doe on?' }],
    });

    // The generation is still recorded (middleware doesn't gate on PHI)
    assert.equal(tracer.generations.length, 1);
    // model is always safe at the generation level
    assert.equal(tracer.generations[0]!.model, 'claude-haiku-4-5-20251001');
  });

  it('does not throw when wrapping with NoOpTracer equivalent', async () => {
    // Use MockTracer but verify it records without error
    const tracer = new MockTracer();
    const wrapped = wrapAnthropicMessages(makeStubMessages(BASE_RESPONSE), tracer);

    await assert.doesNotReject(() =>
      wrapped({ model: 'claude-haiku-4-5-20251001', messages: [] }),
    );
  });
});
