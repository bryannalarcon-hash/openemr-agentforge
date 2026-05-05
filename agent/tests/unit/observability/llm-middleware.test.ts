/**
 * Unit tests for the Anthropic SDK pass-through wrapper + the PHI-safe
 * generation-summary builder. The wrapper used to auto-record every call
 * as a leaf generation; that shape is incompatible with nesting tool
 * dispatches under the LLM call that emitted them, so the wrapper is now
 * a pass-through and recording is the caller's responsibility (via
 * `tracer.generationFrame` for nesting or `tracer.recordGeneration` for
 * leaves).
 *
 * What we now test:
 *   - The wrapper passes the call through and returns the response unmodified.
 *   - The wrapper does NOT auto-record a generation on the tracer.
 *   - `summarizeForGeneration` produces the PHI-safe shape callers ship to
 *     the tracer instead of raw messages.
 *
 * @package   AgentForge
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MockTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';
import {
  summarizeForGeneration,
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
// wrapAnthropicMessages — pass-through behavior
// ---------------------------------------------------------------------------

describe('wrapAnthropicMessages — pass-through', () => {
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

  it('does NOT auto-record a generation (recording is the caller\'s job)', async () => {
    const tracer = new MockTracer();
    const wrapped = wrapAnthropicMessages(makeStubMessages(BASE_RESPONSE), tracer);

    await wrapped({
      model: 'claude-haiku-4-5-20251001',
      messages: [{ role: 'user', content: 'hi' }],
    });

    // Auto-recording would force tools to appear as siblings of the
    // generation under orchestrator.turn instead of as children of the
    // generation itself. The orchestrator now emits a generationFrame
    // explicitly with the response data; this wrapper stays out of it.
    assert.equal(tracer.generations.length, 0,
      'wrapper must not auto-record — orchestrator/briefing emit the generation themselves');
  });

  it('propagates errors from the underlying messages.create', async () => {
    const tracer = new MockTracer();
    const failing: AnthropicMessages = {
      async create(): Promise<AnthropicMessage> {
        throw new Error('upstream-boom');
      },
    };
    const wrapped = wrapAnthropicMessages(failing, tracer);
    await assert.rejects(
      () => wrapped({ model: 'claude-haiku-4-5-20251001', messages: [] }),
      /upstream-boom/,
    );
  });
});

// ---------------------------------------------------------------------------
// summarizeForGeneration — PHI-safe shape summary
// ---------------------------------------------------------------------------

describe('summarizeForGeneration — input shape', () => {
  it('counts messages and system-prompt characters; drops raw content', () => {
    const params: AnthropicCreateParams = {
      model: 'claude-haiku-4-5-20251001',
      system: 'system prompt with PHI in it',
      messages: [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi' },
      ],
    };
    const { input } = summarizeForGeneration(params, BASE_RESPONSE);
    assert.equal(input.messageCount, 2);
    assert.equal(input.systemChars, 'system prompt with PHI in it'.length);
    // Raw messages must NOT be present.
    assert.equal((input as unknown as Record<string, unknown>)['messages'], undefined);
  });

  it('handles a structured (block-array) system prompt', () => {
    const params: AnthropicCreateParams = {
      model: 'claude-haiku-4-5-20251001',
      system: [
        { type: 'text', text: 'aaa' },
        { type: 'text', text: 'bbbbb' },
      ],
      messages: [{ role: 'user', content: 'q' }],
    };
    const { input } = summarizeForGeneration(params, BASE_RESPONSE);
    assert.equal(input.systemChars, 8);
  });

  it('treats undefined system prompt as zero chars', () => {
    const params: AnthropicCreateParams = {
      model: 'claude-haiku-4-5-20251001',
      messages: [{ role: 'user', content: 'q' }],
    };
    const { input } = summarizeForGeneration(params, BASE_RESPONSE);
    assert.equal(input.systemChars, 0);
  });
});

describe('summarizeForGeneration — output shape', () => {
  it('records block types + text length without leaking text', () => {
    const params: AnthropicCreateParams = {
      model: 'claude-haiku-4-5-20251001',
      messages: [{ role: 'user', content: 'hi' }],
    };
    const { output } = summarizeForGeneration(params, BASE_RESPONSE);
    assert.equal(output.blockCount, 1);
    assert.deepEqual(output.blockTypes, ['text']);
    assert.deepEqual(output.toolCalls, []);
    assert.equal(output.textChars, 'The answer is 42.'.length);
    assert.equal(output.stopReason, 'end_turn');
    assert.equal((output as unknown as Record<string, unknown>)['text'], undefined);
  });

  it('records tool names from a tool_use response', () => {
    const params: AnthropicCreateParams = {
      model: 'claude-haiku-4-5-20251001',
      messages: [{ role: 'user', content: 'q' }],
    };
    const response: AnthropicMessage = {
      ...BASE_RESPONSE,
      content: [
        { type: 'text', text: 'I will fetch labs.' },
        { type: 'tool_use', id: 't1', name: 'get_recent_labs', input: {} } as unknown as AnthropicMessage['content'][number],
      ],
      stop_reason: 'tool_use',
    };
    const { output } = summarizeForGeneration(params, response);
    assert.deepEqual(output.blockTypes, ['text', 'tool_use']);
    assert.deepEqual(output.toolCalls, ['get_recent_labs']);
    assert.equal(output.stopReason, 'tool_use');
  });
});
