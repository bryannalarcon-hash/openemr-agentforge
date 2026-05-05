/**
 * Anthropic SDK middleware shim. Originally this wrapper auto-recorded
 * each `messages.create` call as a leaf Langfuse generation. That
 * shape doesn't allow the LLM call's resulting tool dispatches to nest
 * under the generation — they end up as siblings under the
 * surrounding span instead.
 *
 * The wrapper is now a pass-through. Callers that want a generation
 * observation are responsible for emitting one explicitly:
 *
 *   - `tracer.generationFrame(args, fn)` — opens a generation, runs
 *     `fn` in its scope (so spans created inside auto-nest under the
 *     generation), then closes it. Use when subsequent work like
 *     tool dispatch or verification should be tied to this LLM call.
 *
 *   - `tracer.recordGeneration(args)` — records a leaf generation,
 *     no children. Use when the LLM call has no subsequent work
 *     (e.g., the verifier judge).
 *
 * The wrapper still exposes the structural Anthropic types and the
 * helper `summarizeForGeneration` callers use to build the PHI-safe
 * `{ input, output }` summary for either recording API.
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
// PHI-safe summary builder (shared by wrapper, generationFrame callers, and
// recordGeneration callers — system prompt + raw messages are PHI; we ship a
// shape summary instead).
// ---------------------------------------------------------------------------

export interface GenerationInputSummary {
  systemChars: number;
  messageCount: number;
}

export interface GenerationOutputSummary {
  blockCount: number;
  blockTypes: string[];
  toolCalls: string[];
  textChars: number;
  stopReason: string | null;
}

/**
 * Build the PHI-safe `{ input, output }` shape summary that gets attached
 * to a Langfuse generation observation. The summary intentionally drops
 * raw message text and system-prompt content (PHI) and keeps only
 * structural fields (counts, block types, tool names from a closed enum).
 */
export function summarizeForGeneration(
  params: AnthropicCreateParams,
  response: AnthropicMessage,
): { input: GenerationInputSummary; output: GenerationOutputSummary } {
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
  return {
    input: { systemChars: systemLen, messageCount: params.messages.length },
    output: {
      blockCount: response.content.length,
      blockTypes,
      toolCalls,
      textChars: textLen,
      stopReason: response.stop_reason,
    },
  };
}

// ---------------------------------------------------------------------------
// Wrapper (pass-through)
// ---------------------------------------------------------------------------

/**
 * Pass-through wrapper around `messages.create`. Previously auto-recorded a
 * leaf generation on every call; that shape forced tool dispatches to
 * appear as siblings of the LLM call instead of nested under it. Recording
 * is now the caller's responsibility — see `summarizeForGeneration` plus
 * `tracer.generationFrame` (for nesting) or `tracer.recordGeneration`
 * (leaf).
 *
 * @param messages - The `client.messages` object from `@anthropic-ai/sdk`.
 * @param _tracer  - Reserved for future per-call instrumentation (kept on
 *                   the signature to avoid downstream churn at every call site).
 * @returns A function with the same signature as `messages.create`.
 */
export function wrapAnthropicMessages(
  messages: AnthropicMessages,
  _tracer: LlmTracer,
): (params: AnthropicCreateParams) => Promise<AnthropicMessage> {
  return (params: AnthropicCreateParams): Promise<AnthropicMessage> =>
    messages.create(params);
}
