/**
 * Langfuse-backed Tracer implementation. When LANGFUSE_BASE_URL is unset,
 * returns a NoOpTracer so all observability calls are silently discarded
 * without throwing. When configured, all attribute writes pass through the
 * PHI scrubber before being sent to Langfuse.
 *
 * @package   AgentForge
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import type { LangfuseSpanClient, LangfuseTraceClient } from 'langfuse';
import { Langfuse } from 'langfuse';

import type { LlmTracer, Span, Tracer } from '@agent/types';
import { scrubAttrs, scrubPayload } from './scrubber.ts';

/**
 * Per-async-chain trace context. Concurrent HTTP requests each enter their
 * own trace via `tracer.trace(name, fn)` (or the http middleware) and any
 * sub-spans / generations created during that fn attach to it. Without this,
 * a class-level `_activeTrace` field would be clobbered by concurrent
 * requests, scattering spans across unrelated traces.
 */
const traceStorage = new AsyncLocalStorage<LangfuseTraceClient>();

// ---------------------------------------------------------------------------
// Environment config shape
// ---------------------------------------------------------------------------

export interface ObservabilityEnv {
  LANGFUSE_BASE_URL?: string | undefined;
  LANGFUSE_PUBLIC_KEY?: string | undefined;
  LANGFUSE_SECRET_KEY?: string | undefined;
}

// ---------------------------------------------------------------------------
// Langfuse-backed Span wrapper
// ---------------------------------------------------------------------------

class LangfuseSpan implements Span {
  private readonly _span: LangfuseSpanClient;

  constructor(span: LangfuseSpanClient) {
    this._span = span;
  }

  setAttribute(key: string, value: unknown): void {
    const scrubbed = scrubAttrs({ [key]: value });
    if (Object.prototype.hasOwnProperty.call(scrubbed, key)) {
      this._span.update({ metadata: { [key]: scrubbed[key] } });
    }
  }

  setStatus(status: 'ok' | 'error', message?: string): void {
    if (status === 'error') {
      this._span.update({ level: 'ERROR', statusMessage: message ?? 'error' });
    } else {
      this._span.update({ level: 'DEFAULT', statusMessage: message });
    }
  }

  end(): void {
    // Set endTime via update() before end() — the SDK's end() params type
    // omits endTime (it auto-stamps internally), but observed behavior
    // showed sub-spans rendering 0ms in the UI without an explicit value.
    // Setting it via update() forces it onto the wire.
    this._span.update({ endTime: new Date() });
    this._span.end();
  }
}

// ---------------------------------------------------------------------------
// Langfuse-backed Tracer
// ---------------------------------------------------------------------------

/**
 * Full Langfuse-backed LlmTracer. Initialised with a live Langfuse client;
 * all attribute writes pass through the PHI scrubber.
 */
class LangfuseTracer implements LlmTracer {
  private readonly _client: Langfuse;

  constructor(client: Langfuse) {
    this._client = client;
  }

  startSpan(name: string, attrs: Record<string, unknown> = {}): Span {
    const trace = this._getOrCreateTrace(name);
    const scrubbed = scrubAttrs(attrs);
    const lfSpan = trace.span({
      name,
      metadata: Object.keys(scrubbed).length > 0 ? scrubbed : undefined,
    });
    return new LangfuseSpan(lfSpan);
  }

  async trace<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T> {
    const trace = this._client.trace({ name });
    const startTime = Date.now();
    const lfSpan = trace.span({ name });
    const span = new LangfuseSpan(lfSpan);
    // Run fn inside an AsyncLocalStorage scope holding this trace. All
    // startSpan / recordGeneration calls during fn (including transitively
    // through awaits) attach to `trace`, never to a new top-level trace.
    return traceStorage.run(trace, async () => {
      try {
        const result = await fn(span);
        lfSpan.end({ statusMessage: 'ok' });
        trace.update({
          output: { status: 'ok', durationMs: Date.now() - startTime },
        });
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        lfSpan.end({ statusMessage: message, level: 'ERROR' });
        trace.update({
          output: { status: 'error', durationMs: Date.now() - startTime },
        });
        throw err;
      } finally {
        // Flush is async; we call it but do not await to keep trace() non-blocking.
        void this._client.flushAsync().catch(() => undefined);
      }
    });
  }

  recordGeneration(args: {
    model: string;
    input: unknown;
    output: unknown;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    startTime?: Date;
  }): void {
    const trace = traceStorage.getStore() ?? this._client.trace({ name: 'generation' });
    const usage: Record<string, number> = {
      input: args.inputTokens,
      output: args.outputTokens,
      total: args.inputTokens + args.outputTokens,
    };
    if (args.cacheReadTokens !== undefined) {
      usage['cacheReadInputTokens'] = args.cacheReadTokens;
    }
    if (args.cacheWriteTokens !== undefined) {
      usage['cacheCreationInputTokens'] = args.cacheWriteTokens;
    }

    // recordGeneration is called AFTER the LLM call returns. We don't
    // know the actual startTime here (the tracer is called post-hoc by
    // wrapAnthropicMessages); the best approximation is "endTime minus a
    // tiny epsilon" so latency renders as ~0 instead of being null. For
    // accurate per-generation latency, wrapAnthropicMessages would need
    // to pass startTime through — left as a follow-up.
    //
    // Caller (wrapAnthropicMessages) is responsible for passing a
    // PHI-safe SUMMARY in `args.input`/`args.output`. The scrubber here
    // is a backstop — it walks objects and drops PHI-named keys but does
    // not redact arbitrary string values, so untrusted callers could
    // still leak PHI through a `system: '...'` string.
    const endTime = new Date();
    trace.generation({
      name: 'llm-call',
      model: args.model,
      input: scrubPayload(args.input),
      output: scrubPayload(args.output),
      usage,
      ...(args.startTime ? { startTime: args.startTime } : {}),
      endTime,
    });
  }

  /** Returns the ID of the currently active trace, or undefined. */
  currentTraceId(): string | undefined {
    return traceStorage.getStore()?.traceId;
  }

  /**
   * Attach an eval score to the originating trace by trace ID.
   * Called by S1 Eval Harness to link eval results to traces.
   */
  async score(args: {
    traceId: string;
    name: string;
    value: number;
    comment?: string;
  }): Promise<void> {
    await this._client.score({
      traceId: args.traceId,
      name: args.name,
      value: args.value,
      comment: args.comment,
    });
  }

  private _getOrCreateTrace(name: string): LangfuseTraceClient {
    const fromContext = traceStorage.getStore();
    if (fromContext !== undefined) return fromContext;
    return this._client.trace({ name });
  }
}

// ---------------------------------------------------------------------------
// NoOpTracer (used when LANGFUSE_BASE_URL is unset)
// ---------------------------------------------------------------------------

class NoOpSpan implements Span {
  setAttribute(): void {}
  setStatus(): void {}
  end(): void {}
}

class _NoOpTracer implements LlmTracer {
  startSpan(): Span {
    return new NoOpSpan();
  }

  async trace<T>(_name: string, fn: (span: Span) => Promise<T>): Promise<T> {
    return fn(new NoOpSpan());
  }

  recordGeneration(): void {}

  currentTraceId(): undefined {
    return undefined;
  }

  async score(): Promise<void> {}
}

/** Singleton no-op tracer used when Langfuse is not configured. */
export const NoOpTracerInstance: LlmTracer = new _NoOpTracer();

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Builds and returns the appropriate tracer based on the environment.
 * - If `LANGFUSE_BASE_URL` is unset, returns a `NoOpTracer` that silently
 *   discards all calls without throwing.
 * - Otherwise, initialises a Langfuse client with `LANGFUSE_PUBLIC_KEY` and
 *   `LANGFUSE_SECRET_KEY` and returns a `LangfuseTracer`.
 */
export function buildTracer(env: ObservabilityEnv): LlmTracer {
  if (!env.LANGFUSE_BASE_URL) {
    return NoOpTracerInstance;
  }

  const client = new Langfuse({
    publicKey: env.LANGFUSE_PUBLIC_KEY ?? '',
    secretKey: env.LANGFUSE_SECRET_KEY ?? '',
    baseUrl: env.LANGFUSE_BASE_URL,
    // Disable automatic flushing — we flush explicitly in trace()
    flushAt: 1,
    flushInterval: 0,
  });

  return new LangfuseTracer(client);
}

export type { Tracer, LlmTracer, Span };
