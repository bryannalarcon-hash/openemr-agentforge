/**
 * Briefing path — single-shot LLM call (no tool loop) with the bundle +
 * appointment reason + practitioner specialty in the system prompt.
 * Returns a `FinalAnswer` after an inline verification pass.
 *
 * Two callers:
 *   - System-token (S10 pre-warm worker): `userToken` undefined, the
 *     briefing is rendered ahead of the visit and stored in Layer 2.
 *   - User-token (on-demand inline path): `userToken` set, the briefing
 *     is rendered at chart-open when Layer 2 is cold.
 *
 * Per ARCHITECTURE.md §4.9 + §4.11 #2, failed citations after the
 * inline verifier pass are dropped silently with a hidden-count footer.
 *
 * @package   AgentForge
 */

import type { Citation, FinalAnswer } from '../types/citations.ts';
import type { FhirClient } from '../types/fhir-client.ts';
import type { KnowledgeAssets } from '../types/knowledge.ts';
import type { PatientBundle } from '../types/bundle.ts';
import type { CodedValue } from '../types/fhir.ts';
import type { PatientId, UserId } from '../types/ids.ts';
import type { LlmTracer } from '../types/observability.ts';
import type { JudgeLlm, Verifier } from '../types/verify.ts';
import type {
  AnthropicCreateParams,
  AnthropicMessage,
  AnthropicMessages,
} from '../observability/llm-middleware.ts';
import { summarizeForGeneration } from '../observability/llm-middleware.ts';

import { buildSummaryCard } from './context-builder.ts';
import { buildSystemPrompt } from './system-prompt.ts';

const DEFAULT_MODEL = 'claude-haiku-4-5-20251001';
const DEFAULT_MAX_TOKENS = 1024;
const HIDDEN_COUNT_PREFIX = 'verification failed';

export interface BriefingDeps {
  readonly anthropic: AnthropicMessages;
  readonly verifier: Verifier;
  readonly judgeLlm: JudgeLlm;
  readonly fhir: FhirClient;
  readonly knowledge: KnowledgeAssets;
  /** Optional tracer; when present the briefing's LLM call + verifier
   *  pass are grouped under one generation observation in Langfuse. */
  readonly tracer?: LlmTracer;
}

export interface BriefingInputs {
  readonly bundle: PatientBundle;
  readonly userId: UserId;
  readonly patientId: PatientId;
  /**
   * The FHIR token used for verification re-fetches.
   *   - On the system-token path (pre-warm), this is the system access
   *     token from `TokenSource.getSystemToken()`.
   *   - On the user-token path (inline serve), this is the user's access
   *     token from the SMART launch.
   */
  readonly authToken: string;
  readonly appointmentReason?: CodedValue | null;
  readonly appointmentReasonText?: string | null;
  readonly practitionerSpecialty?: string | null;
  readonly practitionerName?: string | null;
  /**
   * Clinician's job role — drives the briefing's abstraction level.
   * See SystemPromptInputs.clinicianRole for accepted values.
   */
  readonly clinicianRole?: string | null;
  readonly model?: string;
  readonly maxTokens?: number;
}

interface BriefingPayload {
  readonly answer: string;
  readonly citations: Citation[];
  readonly confidence: 'high' | 'medium' | 'low';
}

/**
 * The single-shot briefing prompt asks the model to emit a JSON object
 * matching the FinalAnswer shape directly. We do NOT use tool-use here
 * because there is no follow-up: the next interaction (multi-turn Q&A)
 * builds its own conversation.
 */
const BRIEFING_USER_INSTRUCTION = [
  'Render the visit briefing now.',
  'Respond with a single JSON object on its own with this exact shape:',
  '  {',
  '    "answer": "<concise prose for the clinician>",',
  '    "citations": [ { "resource_type": "...", "resource_id": "...", "claim": "..." } ],',
  '    "confidence": "high" | "medium" | "low"',
  '  }',
  'Every claim in `answer` must be grounded in a `citations[]` entry.',
  'Do not include any prose outside the JSON object.',
].join('\n');

function isCitationLike(value: unknown): value is {
  resource_type: string;
  resource_id: string;
  claim: string;
  field?: string;
} {
  if (typeof value !== 'object' || value === null) return false;
  const o = value as Record<string, unknown>;
  return (
    typeof o['resource_type'] === 'string' &&
    typeof o['resource_id'] === 'string' &&
    typeof o['claim'] === 'string'
  );
}

function parseBriefingResponse(message: AnthropicMessage): BriefingPayload {
  const text = message.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text' && typeof (b as { text?: unknown }).text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim();
  if (text.length === 0) {
    throw new Error('briefing response contained no text');
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) {
    throw new Error('briefing response did not contain a JSON object');
  }
  const json = text.slice(start, end + 1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (err) {
    throw new Error(
      `briefing JSON parse failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('briefing JSON was not an object');
  }
  const o = parsed as Record<string, unknown>;
  if (typeof o['answer'] !== 'string' || !Array.isArray(o['citations'])) {
    throw new Error('briefing JSON missing required fields');
  }
  const confidenceRaw = o['confidence'];
  const confidence: 'high' | 'medium' | 'low' =
    confidenceRaw === 'high' || confidenceRaw === 'medium' || confidenceRaw === 'low'
      ? confidenceRaw
      : 'medium';
  const citations: Citation[] = [];
  for (const c of o['citations']) {
    if (!isCitationLike(c)) continue;
    const cit: Citation = {
      resourceType: c.resource_type,
      resourceId: c.resource_id,
      claim: c.claim,
    };
    // Wave 3 fix: preserve `field` so Class-A verification has the path it
    // needs. The previous parser silently dropped it, which forced every
    // briefing citation to fail with "class-a requires citation.field".
    const rawField = (c as { field?: unknown }).field;
    if (typeof rawField === 'string' && rawField.length > 0) {
      cit.field = rawField;
    }
    citations.push(cit);
  }
  return { answer: o['answer'], citations, confidence };
}

/**
 * Render a briefing. Performs:
 *   1. Build summary card + system prompt (with appointment reason +
 *      practitioner specialty).
 *   2. Single Anthropic messages.create call with no tools.
 *   3. Parse the JSON response into a FinalAnswer.
 *   4. Run inline verification.
 *   5. Drop failed citations silently; if hidden_count > 0, footer the
 *      answer with the count.
 *
 * Throws if the response can't be parsed (the caller decides whether to
 * fall back to a default briefing).
 */
export async function renderBriefing(
  deps: BriefingDeps,
  input: BriefingInputs,
): Promise<FinalAnswer> {
  const summaryCard = buildSummaryCard(input.bundle);
  const systemPrompt = buildSystemPrompt({
    mode: 'briefing',
    summaryCard,
    appointmentReason: input.appointmentReason ?? null,
    appointmentReasonText: input.appointmentReasonText ?? null,
    practitionerSpecialty: input.practitionerSpecialty ?? null,
    practitionerName: input.practitionerName ?? null,
    clinicianRole: input.clinicianRole ?? null,
  });

  const params: AnthropicCreateParams = {
    model: input.model ?? DEFAULT_MODEL,
    max_tokens: input.maxTokens ?? DEFAULT_MAX_TOKENS,
    system: systemPrompt,
    messages: [{ role: 'user', content: BRIEFING_USER_INSTRUCTION }],
  };

  const startTime = new Date();
  const response = await deps.anthropic.create(params);
  const parsed = parseBriefingResponse(response);

  const draft: FinalAnswer = {
    answer: parsed.answer,
    citations: parsed.citations,
    confidence: parsed.confidence,
  };

  // Inline verification pass. Wrap in a generation frame so the verifier's
  // class-* spans nest under the briefing's LLM call in the Langfuse trace.
  const runVerify = (): ReturnType<Verifier['verify']> =>
    deps.verifier.verify(draft, {
      patientId: input.patientId,
      userId: input.userId,
      authToken: input.authToken,
      fhir: deps.fhir,
      knowledge: deps.knowledge,
      judgeLlm: deps.judgeLlm,
    });

  let verifyResult: Awaited<ReturnType<Verifier['verify']>>;
  if (deps.tracer) {
    const summary = summarizeForGeneration(params, response);
    verifyResult = await deps.tracer.generationFrame(
      {
        name: 'briefing.llm-call',
        model: params.model,
        input: summary.input,
        output: summary.output,
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        ...(response.usage.cache_read_input_tokens !== undefined
          ? { cacheReadTokens: response.usage.cache_read_input_tokens }
          : {}),
        ...(response.usage.cache_creation_input_tokens !== undefined
          ? { cacheWriteTokens: response.usage.cache_creation_input_tokens }
          : {}),
        startTime,
      },
      runVerify,
    );
  } else {
    verifyResult = await runVerify();
  }

  if (verifyResult.pass) {
    return draft;
  }

  // Drop failed citations + footer with hidden-count.
  const failedKeys = new Set(
    verifyResult.failures.map((f) => `${f.citation.resourceType}/${f.citation.resourceId}`),
  );
  const kept = draft.citations.filter(
    (c) => !failedKeys.has(`${c.resourceType}/${c.resourceId}`),
  );
  const hiddenCount = draft.citations.length - kept.length;
  const trailer =
    hiddenCount > 0
      ? ` (${hiddenCount} item${hiddenCount === 1 ? '' : 's'} hidden — ${HIDDEN_COUNT_PREFIX})`
      : '';
  const trimmed: FinalAnswer = {
    answer: `${draft.answer}${trailer}`,
    citations: kept,
    confidence: kept.length === 0 ? 'low' : draft.confidence,
  };
  if (draft.uncertainties) trimmed.uncertainties = draft.uncertainties;
  if (draft.refusals) trimmed.refusals = draft.refusals;
  return trimmed;
}
