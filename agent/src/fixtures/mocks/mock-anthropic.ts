/**
 * MockAnthropic — minimal scriptable stand-in for the `messages.create`
 * surface of `@anthropic-ai/sdk` that the S9 Orchestrator uses.
 *
 * The orchestrator calls `client.messages.create(params)` once per LLM
 * round of a tool-use loop; this mock returns the next pre-canned response
 * off a script. Each script entry mirrors the SDK's `Message` shape with
 * exactly the fields the orchestrator + observability layer touch:
 *   - `id`, `model`, `role`
 *   - `content[]` — `text` and `tool_use` blocks (we don't simulate
 *      `thinking` or images here)
 *   - `stop_reason` — `end_turn` | `tool_use` | `max_tokens`
 *   - `usage` — input/output token counts (defaulted if omitted)
 *
 * Tests that need to assert on what the orchestrator sent the model can
 * read `client.messages.calls` after the run.
 *
 * @package   AgentForge
 */

import type {
  AnthropicCreateParams,
  AnthropicMessage,
  AnthropicMessages,
} from '../../observability/llm-middleware.ts';

export type MockToolUseBlock = {
  type: 'tool_use';
  id?: string;
  name: string;
  input: unknown;
};

export type MockTextBlock = {
  type: 'text';
  text: string;
};

export type MockContentBlock = MockToolUseBlock | MockTextBlock;

export type MockStopReason =
  | 'end_turn'
  | 'tool_use'
  | 'max_tokens'
  | 'stop_sequence';

export interface MockScriptedResponse {
  readonly content: MockContentBlock[];
  readonly stop_reason: MockStopReason;
  readonly id?: string;
  readonly model?: string;
  readonly usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

export type MockResponseProducer =
  | MockScriptedResponse
  | ((params: AnthropicCreateParams, callIndex: number) => MockScriptedResponse);

let toolUseCounter = 0;

function nextToolUseId(): string {
  toolUseCounter += 1;
  return `toolu_mock_${toolUseCounter}`;
}

function materialize(
  producer: MockResponseProducer,
  params: AnthropicCreateParams,
  callIndex: number,
): AnthropicMessage {
  const scripted: MockScriptedResponse =
    typeof producer === 'function' ? producer(params, callIndex) : producer;
  const content = scripted.content.map((block) => {
    if (block.type === 'tool_use') {
      return {
        type: 'tool_use',
        id: block.id ?? nextToolUseId(),
        name: block.name,
        input: block.input,
      };
    }
    return { type: 'text', text: block.text };
  });
  const usage = {
    input_tokens: scripted.usage?.input_tokens ?? 100,
    output_tokens: scripted.usage?.output_tokens ?? 50,
    ...(scripted.usage?.cache_read_input_tokens !== undefined
      ? { cache_read_input_tokens: scripted.usage.cache_read_input_tokens }
      : {}),
    ...(scripted.usage?.cache_creation_input_tokens !== undefined
      ? { cache_creation_input_tokens: scripted.usage.cache_creation_input_tokens }
      : {}),
  };
  return {
    id: scripted.id ?? `msg_mock_${callIndex}`,
    model: scripted.model ?? params.model,
    role: 'assistant',
    content,
    stop_reason: scripted.stop_reason,
    usage,
  };
}

export class MockAnthropicMessages implements AnthropicMessages {
  public readonly calls: AnthropicCreateParams[] = [];
  private script: MockResponseProducer[];
  private callIndex = 0;

  constructor(script: MockResponseProducer[]) {
    this.script = [...script];
  }

  setScript(script: MockResponseProducer[]): void {
    this.script = [...script];
    this.callIndex = 0;
    this.calls.length = 0;
  }

  appendScript(...entries: MockResponseProducer[]): void {
    this.script.push(...entries);
  }

  pendingResponseCount(): number {
    return Math.max(0, this.script.length - this.callIndex);
  }

  async create(params: AnthropicCreateParams): Promise<AnthropicMessage> {
    this.calls.push(params);
    if (this.callIndex >= this.script.length) {
      throw new Error(
        `MockAnthropic: no scripted response for call #${this.callIndex + 1}`,
      );
    }
    const producer = this.script[this.callIndex];
    if (producer === undefined) {
      throw new Error(
        `MockAnthropic: script slot ${this.callIndex} is undefined`,
      );
    }
    const callIdx = this.callIndex;
    this.callIndex += 1;
    return materialize(producer, params, callIdx);
  }
}

export class MockAnthropic {
  public readonly messages: MockAnthropicMessages;

  constructor(script: MockResponseProducer[] = []) {
    this.messages = new MockAnthropicMessages(script);
  }

  reset(script: MockResponseProducer[] = []): void {
    this.messages.setScript(script);
  }
}

/** Convenience factory for a single-shot final-text response (no tool use). */
export function textResponse(
  text: string,
  stopReason: MockStopReason = 'end_turn',
): MockScriptedResponse {
  return {
    content: [{ type: 'text', text }],
    stop_reason: stopReason,
  };
}

/** Convenience factory for a tool_use response. */
export function toolUseResponse(
  name: string,
  input: unknown,
  options: { id?: string; precedingText?: string } = {},
): MockScriptedResponse {
  const content: MockContentBlock[] = [];
  if (options.precedingText) {
    content.push({ type: 'text', text: options.precedingText });
  }
  const toolBlock: MockToolUseBlock = { type: 'tool_use', name, input };
  if (options.id !== undefined) toolBlock.id = options.id;
  content.push(toolBlock);
  return {
    content,
    stop_reason: 'tool_use',
  };
}

/** Convenience: submit_final_answer with structured input. */
export function submitFinalAnswerResponse(input: unknown): MockScriptedResponse {
  return toolUseResponse('submit_final_answer', input);
}
