/**
 * Observability contracts (S7). Tracer is the portable surface; LlmTracer
 * is the Langfuse-specific extension that records LLM generations with
 * token + cache accounting.
 *
 * Nesting model: spans created inside a `trace(name, fn)` or
 * `span(name, fn)` callback auto-parent to the surrounding span via
 * AsyncLocalStorage in the implementation. `startSpan(...)` returns a
 * span the caller is responsible for ending. `startChild(...)` creates
 * an explicit-parent child without consulting async-local context.
 *
 * @package   AgentForge
 */

export interface Span {
  setAttribute(key: string, value: unknown): void;
  setStatus(status: 'ok' | 'error', message?: string): void;
  end(): void;
  /**
   * Create a child span explicitly parented to THIS span. Use when you
   * have a span reference in scope and want to nest a sub-span under it
   * regardless of async-local context (e.g., the parent was created in
   * a different async chain that has since exited).
   */
  startChild(name: string, attrs?: Record<string, unknown>): Span;
}

export interface Tracer {
  /**
   * Create a span without auto-end semantics; caller must call end().
   * The span auto-parents to the currently-active span (set by an
   * enclosing `trace(...)` or `span(...)`) when one is in scope, else
   * to the active trace's root.
   */
  startSpan(name: string, attrs?: Record<string, unknown>): Span;

  /**
   * Run `fn` inside a new top-level trace. Spans / generations created
   * inside fn (transitively, including across awaits) auto-parent to
   * this trace's root span. Auto-ends on success/failure.
   */
  trace<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T>;

  /**
   * Run `fn` inside a new span that auto-parents to the currently-active
   * span if one exists, else to the active trace's root. Spans /
   * generations created inside fn auto-parent to THIS span. Auto-ends
   * with status='ok' on resolve or status='error' (with the error
   * message) on rejection, then rethrows.
   */
  span<T>(name: string, fn: (span: Span) => Promise<T>, attrs?: Record<string, unknown>): Promise<T>;
}

/**
 * W2 worker-handoff metadata. When a tool call originates from a
 * supervisor → worker dispatch (LangGraph `intake_extractor` /
 * `evidence_retriever` nodes), the orchestrator attaches this metadata to
 * the tool span so Langfuse can render the routing decision inspectably.
 *
 * `workerId`     — identifies the worker that produced the call. Absent
 *                  for native FHIR-read tools that aren't routed through
 *                  a worker node.
 * `handoffMeta`  — free-form span attributes to record on the handoff
 *                  (e.g., `{ tier: 'session' | 'db' | 'vlm' }`,
 *                  `{ retrieval_hits: 5, rerank_score: 0.91 }`,
 *                  `{ supervisor_reason: 'extraction needed' }`).
 *                  Implementations MUST ensure values are PHI-scrubbed
 *                  before being recorded on the span.
 */
export interface WorkerHandoff {
  workerId?: string;
  handoffMeta?: Record<string, unknown>;
}

export interface GenerationArgs {
  /** Display name for the observation. Defaults to 'llm-call'. */
  name?: string;
  model: string;
  input: unknown;
  output: unknown;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Wall-clock when the LLM call started — required for accurate per-generation latency. */
  startTime?: Date;
}

export interface LlmTracer extends Tracer {
  /**
   * Record a leaf generation observation. Use when the LLM call has no
   * subsequent work nested under it (e.g., the verifier judge). The
   * generation observation is created and ended atomically.
   */
  recordGeneration(args: GenerationArgs): void;

  /**
   * Open a generation observation, run `fn` inside its scope (so any
   * spans / generations created during `fn` auto-nest under this
   * generation via AsyncLocalStorage), then end the generation. Use
   * when the LLM call's response *causes* subsequent work — e.g., the
   * orchestrator's tool dispatches following a tool_use response, or
   * the briefing's verifier pass following the briefing render.
   *
   * The Langfuse data model permits nesting under a generation:
   * `LangfuseGenerationClient` extends `LangfuseObjectClient` which
   * exposes `.span()` / `.generation()` for child observations.
   */
  generationFrame<T>(args: GenerationArgs, fn: () => Promise<T>): Promise<T>;
}
