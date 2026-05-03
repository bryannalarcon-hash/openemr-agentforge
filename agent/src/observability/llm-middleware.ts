/**
 * Anthropic SDK middleware for observability. Wraps `messages.create` calls
 * to record each invocation as a Langfuse generation with model, scrubbed
 * input/output, and token counts (including prompt-cache accounting).
 *
 * Usage: instead of calling `client.messages.create(params)` directly,
 * call `wrapAnthropicMessages(client.messages, tracer)(params)`.
 *
 * The wrapper is deliberately NOT applied via monkey-patching the SDK — the
 * orchestrator calls it explicitly to keep the dependency boundary visible.
 *
 * @package   AgentForge
 */

import type { LlmTracer } from '@agent/types';

// ---------------------------------------------------------------------------
// Anthropic SDK minimal type shims
// (We use structural typing so we don't import the full SDK at this layer,
// keeping this module testable without an Anthropic API key.)
// ---------------------------------------------------------------------------

export interface AnthropicMessage {
  id: string;
  model: string;
  role: 'assistant';
  content: Array<{
    type: string;
    text?: string;
    [key: string]: unknown;
  }>;
  stop_reason: string | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  [key: string]: unknown;
}

export interface AnthropicCreateParams {
  model: string;
  messages: Array<{ role: string; content: unknown }>;
  system?: string | Array<{ type: string; text?: string; [key: string]: unknown }>;
  max_tokens?: number;
  temperature?: number;
  [key: string]: unknown;
}

export interface AnthropicMessages {
  create(params: AnthropicCreateParams): Promise<AnthropicMessage>;
}

// ---------------------------------------------------------------------------
// Wrapper
// ---------------------------------------------------------------------------

/**
 * Returns a decorated `messages.create` function that records every call as a
 * Langfuse generation on the provided `tracer`. Input and output are passed
 * through the tracer's scrubber (via `recordGeneration`, which itself calls
 * `scrubPayload`).
 *
 * @param messages - The `client.messages` object from `@anthropic-ai/sdk`.
 * @param tracer   - An `LlmTracer` (real Langfuse or NoOp).
 * @returns A function with the same signature as `messages.create`.
 */
export function wrapAnthropicMessages(
  messages: AnthropicMessages,
  tracer: LlmTracer,
): (params: AnthropicCreateParams) => Promise<AnthropicMessage> {
  return async (params: AnthropicCreateParams): Promise<AnthropicMessage> => {
    // Stamp before issuing the call so the generation row in Langfuse shows
    // real LLM latency (not the ~0ms it'd show using only endTime).
    const startTime = new Date();
    const response = await messages.create(params);

    const usage = response.usage;
    // Pass a PHI-safe SUMMARY of input/output to the tracer instead of raw
    // payloads. The system prompt + assistant messages contain patient
    // names, MRNs, DOBs, allergies — anything we forward becomes a PHI
    // disclosure to the observability backend. Shape info (message count,
    // block types, tool names from a closed enum) is enough to debug the
    // call structure without leaking the content.
    const systemLen = typeof params.system === 'string'
      ? params.system.length
      : Array.isArray(params.system)
        ? params.system.reduce((sum, b) => sum + (typeof b.text === 'string' ? b.text.length : 0), 0)
        : 0;
    const blockTypes = response.content.map((b) => b.type);
    const toolCalls = response.content
      .filter((b) => b.type === 'tool_use')
      .map((b) => (b as unknown as { name: string }).name);
    const textLen = response.content
      .filter((b) => b.type === 'text')
      .reduce((sum, b) => sum + (typeof b.text === 'string' ? b.text.length : 0), 0);

    tracer.recordGeneration({
      model: params.model,
      input: {
        systemChars: systemLen,
        messageCount: params.messages.length,
      },
      output: {
        blockCount: response.content.length,
        blockTypes,
        toolCalls,
        textChars: textLen,
        stopReason: response.stop_reason,
      },
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cacheReadTokens: usage.cache_read_input_tokens,
      cacheWriteTokens: usage.cache_creation_input_tokens,
      startTime,
    });

    return response;
  };
}
