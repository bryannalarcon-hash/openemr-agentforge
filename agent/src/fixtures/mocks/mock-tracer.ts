/**
 * MockTracer / NoOpTracer — Tracer + LlmTracer no-op implementations.
 * MockTracer records spans for assertion; NoOpTracer discards everything.
 *
 * @package   AgentForge
 */

import type { LlmTracer, Span, Tracer } from '../../types/observability.ts';

export interface RecordedSpan {
  name: string;
  attributes: Record<string, unknown>;
  status: 'unset' | 'ok' | 'error';
  statusMessage?: string;
  ended: boolean;
  startedAt: number;
  endedAt?: number;
}

export interface RecordedGeneration {
  model: string;
  input: unknown;
  output: unknown;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

class RecordingSpan implements Span {
  private readonly record: RecordedSpan;
  constructor(record: RecordedSpan) {
    this.record = record;
  }
  setAttribute(key: string, value: unknown): void {
    this.record.attributes[key] = value;
  }
  setStatus(status: 'ok' | 'error', message?: string): void {
    this.record.status = status;
    if (message !== undefined) this.record.statusMessage = message;
  }
  end(): void {
    this.record.ended = true;
    this.record.endedAt = Date.now();
  }
}

export class MockTracer implements LlmTracer {
  public readonly spans: RecordedSpan[] = [];
  public readonly generations: RecordedGeneration[] = [];

  startSpan(name: string, attrs: Record<string, unknown> = {}): Span {
    const record: RecordedSpan = {
      name,
      attributes: { ...attrs },
      status: 'unset',
      ended: false,
      startedAt: Date.now(),
    };
    this.spans.push(record);
    return new RecordingSpan(record);
  }

  async trace<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T> {
    const span = this.startSpan(name);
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
  }

  recordGeneration(args: RecordedGeneration): void {
    this.generations.push(args);
  }

  reset(): void {
    this.spans.length = 0;
    this.generations.length = 0;
  }
}

class NoOpSpan implements Span {
  setAttribute(): void {}
  setStatus(): void {}
  end(): void {}
}

export class NoOpTracer implements LlmTracer {
  startSpan(): Span {
    return new NoOpSpan();
  }
  async trace<T>(_name: string, fn: (span: Span) => Promise<T>): Promise<T> {
    return fn(new NoOpSpan());
  }
  recordGeneration(): void {}
}
