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

// The reasoning string is forwarded verbatim to Langfuse as part of the
// generation's output payload (see HaikuJudgeLlm.recordGen). The PHI
// scrubber only filters object KEYS, so any PHI inside this free-form
// string would survive — hence the explicit, hard PHI rules in the
// prompt. We accept some residual risk of LLM noncompliance, but the
// alternative (collapsing every disagreement into a single
// 'judge_disagreed' token) hides the WHY from anyone debugging
// unverified chips and makes the trace useless for triage.
const DEFAULT_SYSTEM_PROMPT = [
  'You are an evaluation judge for a clinical co-pilot. Read the prompt',
  'and any supplied resources, then output ONLY a JSON object of the form',
  '{"verdict": true|false, "reasoning": "<thorough explanation>"}.',
  'Do not include any other text outside that JSON object.',
  '',
  'reasoning rules — these are non-negotiable:',
  '- 1–3 sentences. Be thorough about WHY the verdict is true or false.',
  '  Cite the structural reason (e.g. "the cited Observation\'s coded',
  '  display does not match the claim", or "the resource\'s coded',
  '  category is `vital-signs`, not `laboratory`, so the claim that this',
  '  is a lab result is unsupported").',
  '- NEVER include patient-identifying information (PHI). That means:',
  '  no names, no dates of birth, no MRNs, no addresses, no phone',
  '  numbers, no email addresses, no specific ages with sex (e.g. say',
  '  "the patient", not "the 67-year-old woman"). Refer to the resource',
  '  by type ("the Observation", "the MedicationRequest", "the cited',
  '  AllergyIntolerance") rather than by id or by patient identifier.',
  '- It IS fine — and useful — to name a clinical concept, code, or',
  '  value generically (e.g. "an A1c value of 7.4%", "the medication',
  '  lisinopril 10mg", "an allergy to penicillin"). Concepts and codes',
  '  are not PHI; identifiers and demographics are.',
  '- The verdict must be a JSON boolean.',
].join('\n');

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

    // Forward the verdict + reasoning to Langfuse so a debugger can see
    // WHY a claim was rejected. The DEFAULT_SYSTEM_PROMPT forbids PHI
    // in `reasoning`; that's the only PHI gate on this path, so keep
    // the prompt strict if you change the output shape here.
    this.recordGen({
      name: 'judge',
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      items: args.resources?.length ?? 0,
      startTime,
      output: { kind: 'judge', verdict: parsed.verdict, reasoning: parsed.reasoning },
    });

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
      `[{"verdict": true|false, "reasoning": "<thorough 1-3 sentence explanation, NO PHI>"}, ...]`,
      '',
      sections.join('\n\n'),
    ].join('\n');

    // Scale the token budget with batch size — each verdict needs ~30 tokens
    // of output, plus reasoning. Bumped to 160 tokens/item floor 384 so the
    // 1-3 sentence "thorough reasoning" the system prompt now requires
    // actually fits under the cap (the old 80 tokens/item floor 256 was
    // sized for the prior "<one short sentence>" wording).
    const defaultBudget = Math.max(384, args.items.length * 160);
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

    // Forward the per-item verdict tally + reasoning array so a
    // debugger can see, in Langfuse, which items the judge rejected
    // and why. Reasoning text is a free-form string — DEFAULT_SYSTEM_PROMPT
    // forbids PHI in it; that's the only PHI gate on this path.
    this.recordGen({
      name: 'judge-batch',
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      items: args.items.length,
      startTime,
      output: {
        kind: 'judge-batch',
        verdicts: verdicts.map((v) => ({
          verdict: v.verdict,
          ...(v.reasoning !== undefined ? { reasoning: v.reasoning } : {}),
        })),
      },
    });

    return { verdicts, tokensUsed };
  }

  private recordGen(args: {
    name: string;
    inputTokens: number;
    outputTokens: number;
    items: number;
    startTime: Date;
    output: Record<string, unknown>;
  }): void {
    if (this.tracer === undefined) return;
    try {
      this.tracer.recordGeneration({
        name: args.name,
        model: this.model,
        input: { kind: args.name, items: args.items },
        output: args.output,
        inputTokens: args.inputTokens,
        outputTokens: args.outputTokens,
        startTime: args.startTime,
      });
    } catch {
      /* tracing is best-effort; never let it break verification */
    }
  }
}
