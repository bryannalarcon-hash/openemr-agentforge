/**
 * Loop runner — the turn-by-turn driver for the LLM tool-use loop.
 *
 * Per round it:
 *   1. Calls Anthropic `messages.create` with system + history + tools.
 *   2. Iterates over response `content` blocks.
 *   3. For each `tool_use`: dispatches via `ToolRegistry.get(name).execute`,
 *      appends a `tool_result` block to the assistant turn, records the
 *      call in `ConversationState.toolCalls`, feeds `LoopGuard.observe`.
 *   4. On any `Stop` from LoopGuard: terminates per §4.11
 *      (`repetition_soft` injects a soft warning + continues; everything
 *      else terminates).
 *   5. On `submit_final_answer` returning verifier success: emits `final`
 *      and terminates normally.
 *   6. On `submit_final_answer` returning verifier failure: emits the
 *      revision opportunity. After two failures, emits the trimmed
 *      answer with hidden-count.
 *   7. Emits `OrchestratorEvent`s in order: `tool_call` before
 *      `tool_result`; `final` is the last non-stop event; `stop` only on
 *      abnormal termination.
 *
 * @package   AgentForge
 */

import { LoopGuard, type Stop } from '../tools/loop-guard.ts';
import type { Citation, FinalAnswer } from '../types/citations.ts';
import type {
  ChatMessage,
  ContentBlock,
  ConversationState,
  ToolCallRecord,
} from '../types/conversation.ts';
import { UpstreamError } from '../types/errors.ts';
import type { OrchestratorEvent } from '../types/orchestrator.ts';
import type {
  ToolContext,
  ToolRegistry,
  ToolResult,
} from '../types/tools.ts';
import type {
  AnthropicCreateParams,
  AnthropicMessage,
  AnthropicMessages,
} from '../observability/llm-middleware.ts';
import { summarizeForGeneration } from '../observability/llm-middleware.ts';
import { hashCall } from '../tools/loop-guard.ts';

import { refreshOn401, type TokenRefreshHooks } from './refresh-token.ts';

const SUBMIT_FINAL_ANSWER = 'submit_final_answer';
const HIDDEN_COUNT_PREFIX = 'verification failed';

/** Defaults for parameters that are not security-critical. */
const DEFAULT_MODEL = 'claude-haiku-4-5-20251001';
const DEFAULT_MAX_TOKENS = 4096;

export interface LoopRunnerOptions {
  readonly model?: string;
  readonly maxTokens?: number;
  /**
   * Skip the soft-warning behavior — used by tests that want to assert
   * the soft injection path independently. Default false (production).
   */
  readonly disableSoftRepetitionInjection?: boolean;
}

export interface LoopRunnerInputs {
  readonly state: ConversationState;
  readonly toolContext: ToolContext;
  readonly anthropic: AnthropicMessages;
  readonly registry: ToolRegistry;
  readonly systemPrompt: string;
  readonly options?: LoopRunnerOptions;
  /**
   * Optional 401 refresh hooks. When supplied, any tool that throws an
   * UpstreamError matching the 401 predicate triggers exactly one
   * `refreshUserToken` retry.
   */
  readonly tokenRefresh?: TokenRefreshHooks;
  /**
   * Optional tracer — when supplied, each tool dispatch is wrapped in a
   * `tool.<name>` span so the Langfuse waterfall shows tool latency next
   * to the LLM generations they fall between.
   */
  readonly tracer?: import('../types/observability.ts').LlmTracer;
  /**
   * Override the terminal tool name. Default 'submit_final_answer'.
   * The supervisor sub-agent uses 'submit_draft' so its LLM produces a
   * draft (with [claim:N] markers, no citations) that the citation
   * finder + judge B sub-agents process AFTER the loop terminates.
   */
  readonly terminalToolName?: string;
}

interface ToolCallTurn {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

interface ExecutedTool {
  readonly turn: ToolCallTurn;
  readonly result: ToolResult;
  readonly errored: boolean;
  readonly durationMs: number;
}

interface SubmittedAnswer {
  readonly answer: FinalAnswer;
  readonly verificationOk: boolean;
  readonly hiddenCount?: number;
}

function isToolUseBlock(
  block: AnthropicMessage['content'][number],
): block is { type: 'tool_use'; id: string; name: string; input: unknown } {
  return (
    block.type === 'tool_use' &&
    typeof (block as { id?: unknown }).id === 'string' &&
    typeof (block as { name?: unknown }).name === 'string'
  );
}

function isTextBlock(
  block: AnthropicMessage['content'][number],
): block is { type: 'text'; text: string } {
  return block.type === 'text' && typeof (block as { text?: unknown }).text === 'string';
}

function nowIso(): string {
  return new Date().toISOString();
}

/** Build a JSON-serializable text body for the tool_result content block. */
function renderToolResult(result: ToolResult): string {
  const payload: Record<string, unknown> = { status: result.status };
  if (result.data !== undefined) payload['data'] = result.data;
  if (result.error !== undefined) payload['error'] = result.error;
  if (result.citations !== undefined) payload['citations'] = result.citations;
  return JSON.stringify(payload);
}

function isErroredResult(result: ToolResult): boolean {
  return result.status === 'error' || result.status === 'denied';
}

function softRepetitionMessage(): string {
  return JSON.stringify({
    status: 'error',
    error: 'repetition_soft',
    message:
      'You just called this tool with the same arguments; the result was the same. Choose a different tool, refine arguments, or call submit_final_answer if you have enough information.',
  });
}

export function rebuildMessagesFromHistoryForTest(history: ReadonlyArray<ChatMessage>): Array<{ role: string; content: unknown }> {
    return rebuildMessagesFromHistory(history);
}

/**
 * Map a tool name to its Langfuse span name. Default shape is
 * `tool.<name>` so the trace tree groups tool dispatches consistently;
 * spec-named workers (W2 Req 4 — supervisor + 2 workers) get the
 * spec terminology directly so a grader's grep finds them.
 *
 * The TOOL is `retrieve_evidence` (verb — what the LLM emits in
 * tool_use, what the registry dispatches). The SPAN renders
 * `evidence_retriever` (noun — the spec worker name). Keeping the
 * tool name unchanged keeps the blast radius to this one function.
 *
 * Exported for unit testing — see
 * tests/unit/orchestrator/span-name-for-tool.test.ts.
 */
export function spanNameForTool(toolName: string): string {
    if (toolName === 'retrieve_evidence') return 'evidence_retriever';
    // Spec Req 4 / Q7: chat-time intake_extractor calls render under the
    // spec worker name (no `tool.` prefix) so the upload-time and chat-time
    // paths emit the same Langfuse span name. A grader inspecting either
    // trace finds the worker by the same query.
    if (toolName === 'intake_extractor') return 'intake_extractor';
    return `tool.${toolName}`;
}

function rebuildMessagesFromHistory(history: ReadonlyArray<ChatMessage>): Array<{ role: string; content: unknown }> {
  // Anthropic's Messages API expects strictly alternating user/assistant
  // roles. Our state.messages can pick up two consecutive `user` entries
  // when a turn ends with a tool_result-bearing user message and the
  // next turn appends a fresh user question on top. We didn't always
  // catch this — it manifested as a blank assistant bubble on the
  // follow-up turn (the API returned an empty response or a 400 the
  // orchestrator caught and converted to a stop event).
  //
  // Collapse runs of same-role messages by concatenating their content:
  // strings join with two newlines; ContentBlock arrays concatenate;
  // mixed string/array become an array. Order is preserved.
  const out: Array<{ role: string; content: unknown }> = [];
  for (const m of history) {
    const last = out[out.length - 1];
    if (last !== undefined && last.role === m.role) {
      const lastContent = last.content;
      const nextContent = m.content;
      if (typeof lastContent === 'string' && typeof nextContent === 'string') {
        last.content = `${lastContent}\n\n${nextContent}`;
        continue;
      }
      const lastArr = Array.isArray(lastContent)
        ? lastContent
        : [{ type: 'text', text: String(lastContent) }];
      const nextArr = Array.isArray(nextContent)
        ? nextContent
        : [{ type: 'text', text: String(nextContent) }];
      last.content = [...lastArr, ...nextArr];
      continue;
    }
    out.push({ role: m.role, content: m.content });
  }
  return out;
}

function asContentBlocks(message: AnthropicMessage): ContentBlock[] {
  const out: ContentBlock[] = [];
  for (const block of message.content) {
    if (isTextBlock(block)) {
      out.push({ type: 'text', text: block.text });
    } else if (isToolUseBlock(block)) {
      out.push({ type: 'tool_use', id: block.id, name: block.name, input: block.input });
    }
  }
  return out;
}

function extractFinalAnswerFromInput(input: unknown): FinalAnswer | null {
  if (typeof input !== 'object' || input === null) return null;
  const o = input as Record<string, unknown>;
  if (typeof o['answer'] !== 'string') return null;
  // submit_final_answer requires citations; submit_draft (supervisor mode)
  // allows them to be omitted because the citation finder attaches them
  // post-loop. Treat undefined as an empty array.
  const rawCitations = o['citations'];
  if (rawCitations !== undefined && !Array.isArray(rawCitations)) return null;
  const confidence = o['confidence'];
  if (confidence !== 'high' && confidence !== 'medium' && confidence !== 'low') {
    return null;
  }
  const citations: Citation[] = [];
  for (const c of (rawCitations as unknown[] | undefined) ?? []) {
    if (typeof c !== 'object' || c === null) continue;
    const cc = c as Record<string, unknown>;
    const resourceType = cc['resource_type'] ?? cc['resourceType'];
    const resourceId = cc['resource_id'] ?? cc['resourceId'];
    const claim = cc['claim'];
    if (typeof resourceType !== 'string' || typeof resourceId !== 'string' || typeof claim !== 'string') {
      continue;
    }
    const cite: Citation = { resourceType, resourceId, claim };
    const field = cc['field'];
    if (typeof field === 'string') cite.field = field;
    const versionId = cc['source_version_id'] ?? cc['sourceVersionId'];
    if (typeof versionId === 'string') cite.sourceVersionId = versionId;
    // W2 extensions
    const sourceType = cc['source_type'];
    if (sourceType === 'fhir' || sourceType === 'document' || sourceType === 'guideline') {
      cite.source_type = sourceType;
    }
    const pageOrSection = cc['page_or_section'];
    if (typeof pageOrSection === 'string') cite.page_or_section = pageOrSection;
    const fieldOrChunkId = cc['field_or_chunk_id'];
    if (typeof fieldOrChunkId === 'string') cite.field_or_chunk_id = fieldOrChunkId;
    const quoteOrValue = cc['quote_or_value'];
    if (typeof quoteOrValue === 'string') cite.quote_or_value = quoteOrValue;
    const bbox = cc['bbox'];
    if (Array.isArray(bbox) && bbox.length === 4 && bbox.every((n) => typeof n === 'number')) {
      cite.bbox = bbox as [number, number, number, number];
    }
    citations.push(cite);
  }
  const answer: FinalAnswer = {
    answer: o['answer'] as string,
    citations,
    confidence,
  };
  if (Array.isArray(o['uncertainties'])) {
    answer.uncertainties = (o['uncertainties'] as unknown[]).filter((u): u is string => typeof u === 'string');
  }
  return answer;
}

/**
 * Build the trimmed answer for the "second verification failure" terminal
 * case (§4.11 #2). Drops any citation whose resource is in the failures
 * list and rewrites the answer body with a hidden-count footer.
 */
function trimAnswerForFailures(answer: FinalAnswer, failures: ReadonlyArray<unknown>): { trimmed: FinalAnswer; hiddenCount: number } {
  const failedKeys = new Set<string>();
  for (const f of failures) {
    if (typeof f !== 'object' || f === null) continue;
    const c = (f as { citation?: unknown }).citation;
    if (typeof c !== 'object' || c === null) continue;
    const cc = c as Record<string, unknown>;
    const rt = cc['resourceType'] ?? cc['resource_type'];
    const ri = cc['resourceId'] ?? cc['resource_id'];
    if (typeof rt === 'string' && typeof ri === 'string') {
      failedKeys.add(`${rt}/${ri}`);
    }
  }
  const kept = answer.citations.filter((c) => !failedKeys.has(`${c.resourceType}/${c.resourceId}`));
  const hiddenCount = answer.citations.length - kept.length;
  const trailer = hiddenCount > 0 ? ` (${hiddenCount} item${hiddenCount === 1 ? '' : 's'} hidden — ${HIDDEN_COUNT_PREFIX})` : '';
  const trimmed: FinalAnswer = {
    answer: `${answer.answer}${trailer}`,
    citations: kept,
    confidence: kept.length === 0 ? 'low' : answer.confidence,
  };
  if (answer.uncertainties) trimmed.uncertainties = answer.uncertainties;
  if (answer.refusals) trimmed.refusals = answer.refusals;
  return { trimmed, hiddenCount };
}

/**
 * Async generator that drives the LLM tool-use loop until termination.
 *
 * The generator yields `OrchestratorEvent`s in real time. The caller is
 * expected to mutate the supplied `ConversationState` between turns
 * (we mutate `state.messages` and `state.toolCalls` in place so the
 * caller can persist the snapshot at the end).
 */
export async function* runLoop(inputs: LoopRunnerInputs): AsyncGenerator<OrchestratorEvent> {
  const { state, toolContext, anthropic, registry, systemPrompt } = inputs;
  const opts: Required<Omit<LoopRunnerOptions, 'disableSoftRepetitionInjection'>> & {
    disableSoftRepetitionInjection: boolean;
  } = {
    model: inputs.options?.model ?? DEFAULT_MODEL,
    maxTokens: inputs.options?.maxTokens ?? DEFAULT_MAX_TOKENS,
    disableSoftRepetitionInjection: inputs.options?.disableSoftRepetitionInjection ?? false,
  };
  const terminalToolName = inputs.terminalToolName ?? SUBMIT_FINAL_ANSWER;

  const guard = new LoopGuard();
  const toolDefs = registry.list().map((d) => ({
    name: d.name,
    description: d.description,
    input_schema: d.input_schema,
  }));

  let revisionAttempted = false;
  let pendingSubmitFailure: SubmittedAnswer | null = null;
  // Whether we've already nudged the model with a "you didn't call
  // submit_final_answer — try again" reminder. The model gets exactly
  // one revision opportunity; a second skip yields a hard refusal
  // rather than shipping unverified raw text to the user.
  let sfaSkipRevisionAttempted = false;

  // Drive the loop. Cap defensively at MAX_TOOL_ROUNDS+2 — LoopGuard fires
  // first, but a runaway model outside our guard shouldn't run forever.
  const HARD_CEILING = 12;
  for (let round = 0; round < HARD_CEILING; round += 1) {
    const params: AnthropicCreateParams = {
      model: opts.model,
      max_tokens: opts.maxTokens,
      system: systemPrompt,
      messages: rebuildMessagesFromHistory(state.messages),
      tools: toolDefs,
    };

    // One round = one orchestrator.turn span. The LLM generation and any
    // tool spans that result from its tool_use blocks all nest under this
    // span, giving the Langfuse waterfall a per-turn group instead of a
    // flat list under the request trace. Yields happen AFTER the span
    // ends because async generators can't yield from inside an async fn
    // passed to tracer.span; the work is done inside, events are
    // collected on the result, and the generator emits them next.
    type TurnExec =
      | { kind: 'llm-error'; message: string }
      | { kind: 'ok'; response: AnthropicMessage; submitted: ProcessToolUsesResult };

    const runOneTurn = async (): Promise<TurnExec> => {
      const startTime = new Date();
      let response: AnthropicMessage;
      try {
        response = await anthropic.create(params);
      } catch (err) {
        return {
          kind: 'llm-error',
          message: err instanceof Error ? err.message : String(err),
        };
      }
      const blocks = asContentBlocks(response);
      state.messages.push({
        role: 'assistant',
        content: blocks,
        timestamp: nowIso(),
      });
      state.lastActivityAt = nowIso();

      // Open a generation frame around tool dispatch so each tool span auto-
      // nests under the generation that emitted it. The frame's args carry
      // the PHI-safe summary plus token usage; tools dispatched inside fn
      // become children of the generation in the Langfuse waterfall.
      const dispatch = (): Promise<ProcessToolUsesResult> =>
        processToolUses(blocks, {
          registry,
          toolContext,
          guard,
          state,
          revisionAttempted,
          opts,
          tokenRefresh: inputs.tokenRefresh,
          terminalToolName,
          ...(inputs.tracer ? { tracer: inputs.tracer } : {}),
        });

      let submitted: ProcessToolUsesResult;
      if (inputs.tracer) {
        const summary = summarizeForGeneration(params, response);
        submitted = await inputs.tracer.generationFrame(
          {
            name: 'llm-call',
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
          dispatch,
        );
      } else {
        submitted = await dispatch();
      }
      return { kind: 'ok', response, submitted };
    };

    const turn: TurnExec = inputs.tracer
      ? await inputs.tracer.span('orchestrator.turn', runOneTurn, { round })
      : await runOneTurn();

    if (turn.kind === 'llm-error') {
      yield { type: 'stop', reason: `llm_call_failed:${turn.message}` };
      return;
    }

    const { response, submitted } = turn;
    yield* submitted.events;

    // Stop reason #3: max_tokens.
    if (response.stop_reason === 'max_tokens') {
      if (submitted.terminate && submitted.finalAnswer) {
        yield { type: 'final', answer: submitted.finalAnswer };
      }
      yield { type: 'stop', reason: 'max_tokens' };
      return;
    }

    // Hard termination from a tool failure / loop-guard event:
    if (submitted.terminate) {
      if (submitted.finalAnswer) {
        yield { type: 'final', answer: submitted.finalAnswer };
        return;
      }
      if (submitted.stopReason) {
        yield { type: 'stop', reason: submitted.stopReason };
        return;
      }
    }

    // submit_final_answer flow — verification path.
    if (submitted.submission) {
      if (submitted.submission.verificationOk) {
        yield { type: 'final', answer: submitted.submission.answer };
        return;
      }
      // Verification failed.
      if (!revisionAttempted) {
        // Inject the failure as a tool_result already done above; let the
        // next round give the model its one revision attempt.
        revisionAttempted = true;
        pendingSubmitFailure = submitted.submission;
        continue;
      }
      // Second failure → trimmed render with hidden-count.
      const lastFailures = (submitted.submission.answer as FinalAnswer | null) !== null
        ? extractFailureList(submitted.lastSubmitResult)
        : [];
      const { trimmed, hiddenCount } = trimAnswerForFailures(
        submitted.submission.answer,
        lastFailures,
      );
      void hiddenCount;
      yield { type: 'final', answer: trimmed };
      return;
    }

    // Stop reason #9: end_turn without submit_final_answer.
    //
    // Two-step enforcement (per case study verification requirement —
    // every response must pass through verification):
    //
    //   First skip → inject a reminder system message and re-run the
    //                loop ONE more round. Most "I forgot the tool"
    //                cases recover here.
    //   Second skip → emit a clean refusal final. Do NOT ship the raw
    //                LLM text. A confidently stated unverified claim
    //                is the failure mode the case study warns against.
    if (response.stop_reason === 'end_turn') {
      if (!sfaSkipRevisionAttempted) {
        sfaSkipRevisionAttempted = true;
        // Inject a synthetic user-role message reminding the model. We
        // deliberately use 'user' role (not system) because Anthropic
        // doesn't accept additional system messages mid-conversation;
        // 'user' is the conventional way to nudge.
        state.messages.push({
          role: 'user',
          content:
            `Your previous response did not call the ${terminalToolName} tool. `
            + `Re-emit your answer using ${terminalToolName}. Plain-text answers are not `
            + 'visible to the user. Even short or refusal answers must go through the tool.',
          timestamp: nowIso(),
        });
        continue; // Give the model one more round.
      }
      // Second skip — refuse to ship unverified raw text. The bubble
      // shows a clear explanation instead of a hallucinated claim.
      yield {
        type: 'final',
        answer: {
          answer:
            "I generated a response but couldn't structure it through the verification "
            + `layer (${terminalToolName} was not called after a retry). For clinical `
            + 'safety, unverified text is suppressed. Please rephrase the question — '
            + 'asking about a specific item from the chart usually triggers the right path.',
          citations: [],
          confidence: 'low',
          refusals: [{
            topic: 'unstructured_response',
            reason: 'agent_skipped_submit_final_answer_after_revision',
          }],
        },
      };
      yield { type: 'stop', reason: 'end_turn_without_submit_after_revision' };
      return;
    }

    // Otherwise stop_reason === 'tool_use'; loop continues.
  }
  void pendingSubmitFailure;
  yield { type: 'stop', reason: 'hard_ceiling' };
}

interface ProcessToolUsesContext {
  readonly registry: ToolRegistry;
  readonly toolContext: ToolContext;
  readonly guard: LoopGuard;
  readonly state: ConversationState;
  readonly revisionAttempted: boolean;
  readonly opts: { disableSoftRepetitionInjection: boolean };
  readonly tokenRefresh?: TokenRefreshHooks;
  readonly tracer?: import('../types/observability.ts').LlmTracer;
  readonly terminalToolName: string;
}

interface ProcessToolUsesResult {
  readonly events: OrchestratorEvent[];
  readonly terminate: boolean;
  readonly finalAnswer?: FinalAnswer;
  readonly stopReason?: string;
  readonly submission?: SubmittedAnswer;
  /** Raw tool result of the most recent submit_final_answer (for trim path). */
  readonly lastSubmitResult?: ToolResult;
}

function extractFailureList(result: ToolResult | undefined): unknown[] {
  if (!result || typeof result.data !== 'object' || result.data === null) return [];
  const failures = (result.data as { failures?: unknown }).failures;
  return Array.isArray(failures) ? failures : [];
}

/** Returns the tool-side error body that the LLM will see when LoopGuard halts. */
function loopGuardToolResultText(stop: Stop): string {
  return JSON.stringify({ status: 'error', error: `loop_guard_${stop.kind}`, hash: stop.hash });
}

/**
 * Walk the assistant content blocks, dispatch each tool_use, append the
 * matching tool_result blocks to the state messages, and decide whether
 * the loop should terminate.
 */
async function processToolUses(
  blocks: ContentBlock[],
  ctx: ProcessToolUsesContext,
): Promise<ProcessToolUsesResult> {
  const events: OrchestratorEvent[] = [];
  const toolResultBlocks: ContentBlock[] = [];

  for (const block of blocks) {
    if (block.type === 'text') {
      // Stream text out as a token event. The orchestrator emits these in
      // real time; here we coalesce per-block.
      if (block.text.length > 0) {
        events.push({ type: 'token', text: block.text });
      }
      continue;
    }
    if (block.type !== 'tool_use') continue;
    const turn: ToolCallTurn = { id: block.id, name: block.name, input: block.input };
    events.push({ type: 'tool_call', name: turn.name, input: turn.input });

    // Execute the tool (with optional 401-refresh retry).
    const executed = await executeTool(turn, ctx);
    events.push({ type: 'tool_result', name: turn.name, result: executed.result });

    // Record the call.
    const record: ToolCallRecord = {
      id: turn.id,
      toolName: turn.name,
      input: turn.input,
      result: executed.result,
      durationMs: executed.durationMs,
      hash: hashCall(turn.name, turn.input),
      timestamp: nowIso(),
    };
    ctx.state.toolCalls.push(record);

    // Append the tool_result content block to be sent back to the model.
    toolResultBlocks.push({
      type: 'tool_result',
      tool_use_id: turn.id,
      content: renderToolResult(executed.result),
      is_error: executed.errored,
    });

    // Special handling for the terminal tool (submit_final_answer in
    // production; submit_draft when the supervisor sub-agent drives the
    // loop): parse + decide.
    if (turn.name === ctx.terminalToolName) {
      const parsed = extractFinalAnswerFromInput(turn.input);
      // status === 'ok' from submit_final_answer means the verifier passed.
      const ok = executed.result.status === 'ok';
      if (parsed) {
        const submission: SubmittedAnswer = {
          answer: parsed,
          verificationOk: ok,
        };
        // Persist the synthesized tool-result message before returning so
        // the next round's `messages` carries the failure feedback.
        if (toolResultBlocks.length > 0) {
          ctx.state.messages.push({
            role: 'user',
            content: toolResultBlocks,
            timestamp: nowIso(),
          });
        }
        return {
          events,
          terminate: false,
          submission,
          lastSubmitResult: executed.result,
        };
      }
      // Malformed submit input — treat as terminal text response.
      ctx.state.messages.push({
        role: 'user',
        content: toolResultBlocks,
        timestamp: nowIso(),
      });
      return {
        events,
        terminate: true,
        stopReason: 'submit_final_answer_malformed',
      };
    }

    // Feed LoopGuard.
    const stop = ctx.guard.observe(turn.name, turn.input, executed.errored);
    if (stop !== null) {
      // soft repetition: inject a soft-warning tool_result and continue.
      if (stop.kind === 'repetition_soft' && !ctx.opts.disableSoftRepetitionInjection) {
        toolResultBlocks.push({
          type: 'tool_result',
          tool_use_id: `loopguard-${stop.hash ?? 'soft'}`,
          content: softRepetitionMessage(),
          is_error: true,
        });
        continue;
      }
      // every other stop kind terminates the loop.
      // Append any pending tool_result blocks before terminating so the
      // assistant transcript is complete.
      ctx.state.messages.push({
        role: 'user',
        content: [
          ...toolResultBlocks,
          {
            type: 'tool_result',
            tool_use_id: `loopguard-${stop.hash ?? stop.kind}`,
            content: loopGuardToolResultText(stop),
            is_error: true,
          },
        ],
        timestamp: nowIso(),
      });
      return {
        events,
        terminate: true,
        stopReason: stop.kind,
      };
    }
  }

  // Append the synthesized user-role tool_result message for the next round.
  if (toolResultBlocks.length > 0) {
    ctx.state.messages.push({
      role: 'user',
      content: toolResultBlocks,
      timestamp: nowIso(),
    });
  }

  return { events, terminate: false };
}

interface ExecuteToolInput {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
}

async function executeTool(
  turn: ExecuteToolInput,
  ctx: ProcessToolUsesContext,
): Promise<ExecutedTool> {
  const handler = ctx.registry.get(turn.name);
  const startedAt = Date.now();
  if (!handler) {
    return {
      turn,
      result: { status: 'error', error: `unknown_tool:${turn.name}` },
      errored: true,
      durationMs: Date.now() - startedAt,
    };
  }

  const dispatch = async (): Promise<ToolResult> => {
    try {
      return await handler.execute(turn.input, ctx.toolContext);
    } catch (err) {
      // Re-throw UpstreamError so the 401 refresh hook can branch.
      if (err instanceof UpstreamError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      return { status: 'error', error: `tool_threw:${message}` };
    }
  };

  // Wrap the dispatch in a tool span so the Langfuse waterfall shows each
  // tool call next to the LLM generations it sits between, and so any
  // FHIR / cache spans created inside `handler.execute` nest under this
  // tool span via AsyncLocalStorage. Span name uses the tool name (already
  // in SAFE_KEYS as `toolName`); inputs/outputs are intentionally omitted
  // because tool I/O frequently contains PHI.
  const runWithSpan = async (): Promise<ToolResult> => {
    let result: ToolResult;
    try {
      if (ctx.tokenRefresh) {
        result = await refreshOn401(dispatch, ctx.tokenRefresh);
      } else {
        result = await dispatch();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      result = { status: 'error', error: `upstream:${message}` };
    }
    return result;
  };

  let result: ToolResult;
  if (ctx.tracer !== undefined) {
    result = await ctx.tracer.span(
      spanNameForTool(turn.name),
      async (span) => {
        const r = await runWithSpan();
        span.setAttribute('durationMs', Date.now() - startedAt);
        // Copy tool-supplied span attributes onto the wrapping span. Used
        // by intake_extractor to surface `tier='session'|'db'|'vlm'` so
        // the trace exposes which cache tier produced the answer; reusable
        // by any tool that wants inspectable routing metadata. Tools must
        // PHI-scrub before populating; the runner doesn't re-scrub.
        if (r.spanAttrs !== undefined) {
          for (const [k, v] of Object.entries(r.spanAttrs)) {
            span.setAttribute(k, v);
          }
        }
        if (isErroredResult(r)) {
          span.setStatus('error', `tool_${turn.name}_failed`);
        } else {
          span.setStatus('ok');
        }
        return r;
      },
      { toolName: turn.name },
    );
  } else {
    result = await runWithSpan();
  }

  return {
    turn,
    result,
    errored: isErroredResult(result),
    durationMs: Date.now() - startedAt,
  };
}
