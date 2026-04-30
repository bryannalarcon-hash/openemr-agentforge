/**
 * Langfuse-backed Tracer implementation. When LANGFUSE_BASE_URL is unset,
 * returns a NoOpTracer so all observability calls are silently discarded
 * without throwing. When configured, all attribute writes pass through the
 * PHI scrubber before being sent to Langfuse.
 *
 * @package   AgentForge
 */

import type { LangfuseSpanClient, LangfuseTraceClient } from 'langfuse';
import { Langfuse } from 'langfuse';

import type { LlmTracer, Span, Tracer } from '@agent/types';
import { scrubAttrs, scrubPayload } from './scrubber.ts';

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
  /** The active trace used as parent for all spans created by this tracer. */
  private _activeTrace: LangfuseTraceClient | null = null;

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
    this._activeTrace = trace;
    const startTime = Date.now();
    const lfSpan = trace.span({ name });
    const span = new LangfuseSpan(lfSpan);
    try {
      const result = await fn(span);
      lfSpan.end({ endTime: new Date(), statusMessage: 'ok' });
      trace.update({
        output: { status: 'ok', durationMs: Date.now() - startTime },
      });
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      lfSpan.end({ endTime: new Date(), statusMessage: message, level: 'ERROR' });
      trace.update({
        output: { status: 'error', durationMs: Date.now() - startTime },
      });
      throw err;
    } finally {
      this._activeTrace = null;
      // Flush is async; we call it but do not await to keep trace() non-blocking.
      void this._client.flushAsync().catch(() => undefined);
    }
  }

  recordGeneration(args: {
    model: string;
    input: unknown;
    output: unknown;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  }): void {
    const trace = this._activeTrace ?? this._client.trace({ name: 'generation' });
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

    trace.generation({
      name: 'llm-call',
      model: args.model,
      input: scrubPayload(args.input),
      output: scrubPayload(args.output),
      usage,
    });
  }

  /** Returns the ID of the currently active trace, or undefined. */
  currentTraceId(): string | undefined {
    return this._activeTrace?.traceId;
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
    if (this._activeTrace !== null) return this._activeTrace;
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
