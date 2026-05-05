/**
 * MockTracer / NoOpTracer — Tracer + LlmTracer no-op implementations.
 * MockTracer records spans for assertion (including parent-child links so
 * tests can verify nesting); NoOpTracer discards everything.
 *
 * Nesting model mirrors the production tracer: inside `trace(name, fn)` or
 * `span(name, fn)`, a module-level AsyncLocalStorage holds the innermost
 * active span. `startSpan(...)` consults it to assign `parentName`.
 * `Span.startChild(...)` parents explicitly to the receiving span.
 *
 * @package   AgentForge
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import type { LlmTracer, Span, Tracer } from '../../types/observability.ts';

export interface RecordedSpan {
  name: string;
  attributes: Record<string, unknown>;
  status: 'unset' | 'ok' | 'error';
  statusMessage?: string;
  ended: boolean;
  startedAt: number;
  endedAt?: number;
  /** Name of the parent span/generation if one was active when this span was created. */
  parentName?: string;
}

export interface RecordedGeneration {
  /** Display name for the observation. Defaults to 'llm-call'. */
  name?: string;
  model: string;
  input: unknown;
  output: unknown;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Name of the span/generation this generation nested under (if any). */
  parentName?: string;
  /** True if this generation was created as a frame (open scope), not a leaf. */
  isFrame?: boolean;
}

/**
 * Internal representation of an observation in async-local-storage scope.
 * Either a span (RecordedSpan) or a generation that was opened via
 * generationFrame and pushed onto the active-parent stack.
 */
type ParentRecord =
  | { kind: 'span'; record: RecordedSpan }
  | { kind: 'generation'; record: RecordedGeneration };

function parentName(p: ParentRecord | undefined): string | undefined {
  if (p === undefined) return undefined;
  return p.kind === 'span' ? p.record.name : (p.record.name ?? 'llm-call');
}

class RecordingSpan implements Span {
  private readonly record: RecordedSpan;
  private readonly tracer: MockTracer;
  constructor(record: RecordedSpan, tracer: MockTracer) {
    this.record = record;
    this.tracer = tracer;
  }
  setAttribute(key: string, value: unknown): void {
    this.record.attributes[key] = value;
  }
  setStatus(status: 'ok' | 'error', message?: string): void {
    this.record.status = status;
    if (message !== undefined) this.record.statusMessage = message;
  }
  startChild(name: string, attrs: Record<string, unknown> = {}): Span {
    // Explicit-parent: child's parentName is THIS span's name regardless
    // of async-local context.
    const child: RecordedSpan = {
      name,
      attributes: { ...attrs },
      status: 'unset',
      ended: false,
      startedAt: Date.now(),
      parentName: this.record.name,
    };
    this.tracer._pushSpan(child);
    return new RecordingSpan(child, this.tracer);
  }
  end(): void {
    this.record.ended = true;
    this.record.endedAt = Date.now();
  }
}

export class MockTracer implements LlmTracer {
  public readonly spans: RecordedSpan[] = [];
  public readonly generations: RecordedGeneration[] = [];
  /**
   * Per-MockTracer AsyncLocalStorage tracking the innermost active
   * parent — either a span or an open generation frame. Instance-level
   * so concurrent tests with their own MockTracer don't cross-contaminate.
   */
  private readonly _currentParent = new AsyncLocalStorage<ParentRecord>();

  /** Internal: append a span record. Called by RecordingSpan.startChild. */
  _pushSpan(record: RecordedSpan): void {
    this.spans.push(record);
  }

  startSpan(name: string, attrs: Record<string, unknown> = {}): Span {
    const parent = this._currentParent.getStore();
    const pName = parentName(parent);
    const record: RecordedSpan = {
      name,
      attributes: { ...attrs },
      status: 'unset',
      ended: false,
      startedAt: Date.now(),
      ...(pName !== undefined ? { parentName: pName } : {}),
    };
    this.spans.push(record);
    return new RecordingSpan(record, this);
  }

  async trace<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T> {
    const span = this.startSpan(name);
    const record = this.spans[this.spans.length - 1]!;
    return this._currentParent.run({ kind: 'span', record }, async () => {
      try {
        const result = await fn(span);
        span.setStatus('ok');
        return result;
      } catch (err) {
        span.setStatus('error', err instanceof Error ? err.message : String(err));
        throw err;
      } finally {
        span.end();
      }
    });
  }

  async span<T>(
    name: string,
    fn: (span: Span) => Promise<T>,
    attrs: Record<string, unknown> = {},
  ): Promise<T> {
    const span = this.startSpan(name, attrs);
    const record = this.spans[this.spans.length - 1]!;
    // Mirror LangfuseTracer.span: auto-end + auto-error on throw, but DON'T
    // auto-set 'ok' on success — callers manage their own success status
    // (e.g., verifier distinguishes verify-fail from crashed).
    return this._currentParent.run({ kind: 'span', record }, async () => {
      try {
        const result = await fn(span);
        return result;
      } catch (err) {
        span.setStatus('error', err instanceof Error ? err.message : String(err));
        throw err;
      } finally {
        span.end();
      }
    });
  }

  recordGeneration(args: Omit<RecordedGeneration, 'parentName' | 'isFrame'>): void {
    const parent = this._currentParent.getStore();
    const pName = parentName(parent);
    this.generations.push({
      ...args,
      ...(pName !== undefined ? { parentName: pName } : {}),
    });
  }

  async generationFrame<T>(
    args: Omit<RecordedGeneration, 'parentName' | 'isFrame'>,
    fn: () => Promise<T>,
  ): Promise<T> {
    const parent = this._currentParent.getStore();
    const pName = parentName(parent);
    const record: RecordedGeneration = {
      ...args,
      isFrame: true,
      ...(pName !== undefined ? { parentName: pName } : {}),
    };
    this.generations.push(record);
    return this._currentParent.run({ kind: 'generation', record }, fn);
  }

  reset(): void {
    this.spans.length = 0;
    this.generations.length = 0;
  }
}

class NoOpSpan implements Span {
  setAttribute(): void {}
  setStatus(): void {}
  startChild(): Span {
    return this;
  }
  end(): void {}
}

export class NoOpTracer implements LlmTracer {
  startSpan(): Span {
    return new NoOpSpan();
  }
  async trace<T>(_name: string, fn: (span: Span) => Promise<T>): Promise<T> {
    return fn(new NoOpSpan());
  }
  async span<T>(_name: string, fn: (span: Span) => Promise<T>): Promise<T> {
    return fn(new NoOpSpan());
  }
  recordGeneration(): void {}
  async generationFrame<T>(_args: unknown, fn: () => Promise<T>): Promise<T> {
    return fn();
  }
}
