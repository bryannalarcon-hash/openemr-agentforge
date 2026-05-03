/**
 * Observability contracts (S7). Tracer is the portable surface; LlmTracer
 * is the Langfuse-specific extension that records LLM generations with
 * token + cache accounting.
 *
 * @package   AgentForge
 */

export interface Span {
  setAttribute(key: string, value: unknown): void;
  setStatus(status: 'ok' | 'error', message?: string): void;
  end(): void;
}

export interface Tracer {
  startSpan(name: string, attrs?: Record<string, unknown>): Span;
  trace<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T>;
}

export interface LlmTracer extends Tracer {
  recordGeneration(args: {
    model: string;
    input: unknown;
    output: unknown;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    /** Wall-clock when the LLM call started — required for accurate per-generation latency. */
    startTime?: Date;
  }): void;
}
