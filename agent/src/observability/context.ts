/**
 * AsyncLocalStorage-based span propagation. `withSpan` establishes a parent
 * span in the current async context and makes it accessible via `currentSpan`
 * to any nested code running in the same async tree — including tool.execute
 * called from within an httpHandler span.
 *
 * @package   AgentForge
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import type { Span, Tracer } from '@agent/types';

/** Context stored in AsyncLocalStorage — the active span and its tracer. */
export interface SpanContext {
  span: Span;
  tracer: Tracer;
}

const storage = new AsyncLocalStorage<SpanContext>();

/**
 * Runs `fn` inside a new span, recording start/end/status/duration via the
 * provided `tracer`. The active span is stored in AsyncLocalStorage so that
 * nested calls to `currentSpan()` see it.
 *
 * @param tracer - The Tracer implementation to use for this span.
 * @param name   - The span name.
 * @param attrs  - Optional initial attributes (run through scrubber at the Tracer layer).
 * @param fn     - The async work to perform inside this span.
 */
export async function withSpan<T>(
  tracer: Tracer,
  name: string,
  attrs: Record<string, unknown>,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return tracer.trace(name, (span) => {
    // Populate initial attributes on the span before running fn
    for (const [key, value] of Object.entries(attrs)) {
      span.setAttribute(key, value);
    }
    return storage.run({ span, tracer }, () => fn(span));
  });
}

/**
 * Returns the Span that is active in the current async context, or `null`
 * if no span is active (e.g. background workers, tests without a span).
 */
export function currentSpan(): Span | null {
  return storage.getStore()?.span ?? null;
}

/**
 * Returns the full SpanContext (span + tracer) for the current async context.
 * Useful when nested code needs to start a child span on the same tracer.
 */
export function currentContext(): SpanContext | null {
  return storage.getStore() ?? null;
}
