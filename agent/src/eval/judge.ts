/**
 * Anthropic-backed JudgeLlm. Calls Haiku by default; the model + max-tokens
 * + system prompt are configurable so a deployment can swap in a different
 * judge without changing call-sites. Tests pass MockJudgeLlm instead of
 * constructing this.
 *
 * The judge prompt convention: include a question and the criteria. The
 * judge replies with JSON `{"verdict": true|false, "reasoning": "..."}`.
 * We parse the first JSON object found in the response.
 *
 * @package   AgentForge
 */

import Anthropic from '@anthropic-ai/sdk';

import { UpstreamError } from '../types/errors.ts';
import type { LlmTracer } from '../types/observability.ts';
import type { JudgeLlm } from '../types/verify.ts';

import { DEFAULT_JUDGE_MODEL } from './cost.ts';

export interface JudgeLlmConfig {
  readonly model?: string;
  readonly defaultMaxTokens?: number;
  readonly apiKey?: string;
  readonly systemPrompt?: string;
  /**
   * Optional base URL override for the Anthropic SDK. When set, the SDK
   * routes calls through this URL instead of api.anthropic.com — useful for
   * local proxies (e.g. tools/cc-proxy/ for Claude Code dev iteration).
   */
  readonly baseUrl?: string;
  /**
   * Optional tracer — when set, each judge call records a generation so
   * Langfuse shows the judge LLM cost and latency alongside the
   * orchestrator's main calls. Without this, judge calls are invisible
   * and trace cost figures undercount by ~half on list answers.
   */
  readonly tracer?: LlmTracer;
}

const DEFAULT_SYSTEM_PROMPT = [
  'You are an evaluation judge. Read the prompt and any supplied resources,',
  'then output ONLY a JSON object of the form',
  '{"verdict": true|false, "reasoning": "<one short sentence>"}.',
  'Do not include any other text. The verdict must be a JSON boolean.',
].join(' ');

interface JudgeResponseText {
  readonly type: 'text';
  readonly text: string;
}

function extractText(content: ReadonlyArray<{ readonly type: string }>): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === 'text') {
      parts.push((block as JudgeResponseText).text);
    }
  }
  return parts.join('\n');
}

function parseVerdict(raw: string): { verdict: boolean; reasoning?: string } {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new UpstreamError(`Judge returned no JSON object: ${raw.slice(0, 200)}`);
  }
  const slice = raw.slice(start, end + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(slice);
  } catch (err) {
    throw new UpstreamError('Judge response was not valid JSON', { cause: err });
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new UpstreamError('Judge response was not a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.verdict !== 'boolean') {
    throw new UpstreamError('Judge response missing boolean "verdict"');
  }
  const out: { verdict: boolean; reasoning?: string } = { verdict: obj.verdict };
  if (typeof obj.reasoning === 'string') out.reasoning = obj.reasoning;
  return out;
}

function parseVerdictArray(raw: string, expectedLen: number): Array<{ verdict: boolean; reasoning?: string }> {
  const start = raw.indexOf('[');
  const end = raw.lastIndexOf(']');
  if (start === -1 || end === -1 || end <= start) {
    throw new UpstreamError(`Judge returned no JSON array: ${raw.slice(0, 200)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch (err) {
    throw new UpstreamError('Judge batch response was not valid JSON', { cause: err });
  }
  if (!Array.isArray(parsed)) {
    throw new UpstreamError('Judge batch response was not a JSON array');
  }
  if (parsed.length !== expectedLen) {
    throw new UpstreamError(`Judge batch returned ${parsed.length} verdicts, expected ${expectedLen}`);
  }
  return parsed.map((item, idx) => {
    if (typeof item !== 'object' || item === null) {
      throw new UpstreamError(`Judge batch item ${idx} was not an object`);
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.verdict !== 'boolean') {
      throw new UpstreamError(`Judge batch item ${idx} missing boolean "verdict"`);
    }
    const out: { verdict: boolean; reasoning?: string } = { verdict: obj.verdict };
    if (typeof obj.reasoning === 'string') out.reasoning = obj.reasoning;
    return out;
  });
}

export class HaikuJudgeLlm implements JudgeLlm {
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly defaultMaxTokens: number;
  private readonly systemPrompt: string;
  private readonly tracer: LlmTracer | undefined;

  constructor(config: JudgeLlmConfig = {}) {
    this.model = config.model ?? DEFAULT_JUDGE_MODEL;
    this.defaultMaxTokens = config.defaultMaxTokens ?? 512;
    this.systemPrompt = config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
    this.tracer = config.tracer;
    const init: ConstructorParameters<typeof Anthropic>[0] = {};
    if (config.apiKey !== undefined) init.apiKey = config.apiKey;
    if (config.baseUrl !== undefined) init.baseURL = config.baseUrl;
    this.client = new Anthropic(init);
  }

  async judge(args: {
    prompt: string;
    resources?: unknown[];
    maxTokens?: number;
  }): Promise<{ verdict: boolean; reasoning?: string; tokensUsed: number }> {
    const userContent =
      args.resources && args.resources.length > 0
        ? `${args.prompt}\n\nResources:\n${JSON.stringify(args.resources, null, 2)}`
        : args.prompt;
    const startTime = new Date();

    let response: Awaited<ReturnType<typeof this.client.messages.create>>;
    try {
      response = await this.client.messages.create({
        model: this.model,
        max_tokens: args.maxTokens ?? this.defaultMaxTokens,
        system: this.systemPrompt,
        messages: [{ role: 'user', content: userContent }],
      });
    } catch (err) {
      throw new UpstreamError('Judge LLM call failed', { cause: err });
    }

    if (!('content' in response)) {
      throw new UpstreamError('Judge LLM returned a streaming response, expected non-stream');
    }
    const text = extractText(response.content);
    const parsed = parseVerdict(text);
    const tokensUsed = response.usage.input_tokens + response.usage.output_tokens;

    this.recordGen('judge', response.usage.input_tokens, response.usage.output_tokens, args.resources?.length ?? 0, startTime);

    const out: { verdict: boolean; reasoning?: string; tokensUsed: number } = {
      verdict: parsed.verdict,
      tokensUsed,
    };
    if (parsed.reasoning !== undefined) out.reasoning = parsed.reasoning;
    return out;
  }

  async judgeBatch(args: {
    items: ReadonlyArray<{ prompt: string; resources?: unknown[] }>;
    maxTokens?: number;
  }): Promise<{
    verdicts: ReadonlyArray<{ verdict: boolean; reasoning?: string }>;
    tokensUsed: number;
  }> {
    if (args.items.length === 0) {
      return { verdicts: [], tokensUsed: 0 };
    }
    if (args.items.length === 1) {
      // Single item — defer to judge() so we keep the simpler prompt
      // shape and don't pay JSON-array parse overhead.
      const only = args.items[0]!;
      const single = await this.judge({
        prompt: only.prompt,
        ...(only.resources !== undefined ? { resources: only.resources } : {}),
        ...(args.maxTokens !== undefined ? { maxTokens: args.maxTokens } : {}),
      });
      return {
        verdicts: [{ verdict: single.verdict, ...(single.reasoning !== undefined ? { reasoning: single.reasoning } : {}) }],
        tokensUsed: single.tokensUsed,
      };
    }

    // Pack all items into one prompt. Each gets a [n] index so the
    // judge can emit a JSON array of verdicts in matching order.
    const sections = args.items.map((item, idx) => {
      const head = `[${idx + 1}] ${item.prompt}`;
      if (item.resources && item.resources.length > 0) {
        return `${head}\nResources [${idx + 1}]:\n${JSON.stringify(item.resources, null, 2)}`;
      }
      return head;
    });
    const userContent = [
      `Verify each of the ${args.items.length} clinical claims below against its cited FHIR resources.`,
      `Output ONLY a JSON array with exactly ${args.items.length} entries, in order:`,
      `[{"verdict": true|false, "reasoning": "<one short sentence>"}, ...]`,
      '',
      sections.join('\n\n'),
    ].join('\n');

    // Scale the token budget with batch size — each verdict needs ~30 tokens
    // of output, plus reasoning. Leave headroom: 80 tokens/item, floor 256.
    const defaultBudget = Math.max(256, args.items.length * 80);
    const startTime = new Date();
    let response: Awaited<ReturnType<typeof this.client.messages.create>>;
    try {
      response = await this.client.messages.create({
        model: this.model,
        max_tokens: args.maxTokens ?? defaultBudget,
        system: this.systemPrompt,
        messages: [{ role: 'user', content: userContent }],
      });
    } catch (err) {
      throw new UpstreamError('Judge LLM batch call failed', { cause: err });
    }
    if (!('content' in response)) {
      throw new UpstreamError('Judge LLM returned a streaming response, expected non-stream');
    }
    const text = extractText(response.content);
    const verdicts = parseVerdictArray(text, args.items.length);
    const tokensUsed = response.usage.input_tokens + response.usage.output_tokens;

    this.recordGen('judge-batch', response.usage.input_tokens, response.usage.output_tokens, args.items.length, startTime);

    return { verdicts, tokensUsed };
  }

  private recordGen(name: string, inputTokens: number, outputTokens: number, items: number, startTime: Date): void {
    if (this.tracer === undefined) return;
    try {
      this.tracer.recordGeneration({
        model: this.model,
        input: { kind: name, items },
        output: { kind: name },
        inputTokens,
        outputTokens,
        startTime,
      });
    } catch {
      /* tracing is best-effort; never let it break verification */
    }
  }
}
