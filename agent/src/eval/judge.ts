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

export class HaikuJudgeLlm implements JudgeLlm {
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly defaultMaxTokens: number;
  private readonly systemPrompt: string;

  constructor(config: JudgeLlmConfig = {}) {
    this.model = config.model ?? DEFAULT_JUDGE_MODEL;
    this.defaultMaxTokens = config.defaultMaxTokens ?? 512;
    this.systemPrompt = config.systemPrompt ?? DEFAULT_SYSTEM_PROMPT;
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

    const out: { verdict: boolean; reasoning?: string; tokensUsed: number } = {
      verdict: parsed.verdict,
      tokensUsed,
    };
    if (parsed.reasoning !== undefined) out.reasoning = parsed.reasoning;
    return out;
  }
}
