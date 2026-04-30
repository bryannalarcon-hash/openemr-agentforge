/**
 * Unit tests for AsyncLocalStorage span propagation.
 * Covers: withSpan wrapping, currentSpan in nested async calls,
 * null outside span context, and parent/child relationship.
 *
 * @package   AgentForge
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MockTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';
import { currentContext, currentSpan, withSpan } from '../../../src/observability/context.ts';

describe('currentSpan', () => {
  it('returns null when no span is active', () => {
    assert.equal(currentSpan(), null);
  });

  it('returns the active span inside withSpan', async () => {
    const tracer = new MockTracer();
    let capturedSpan = null;

    await withSpan(tracer, 'test-span', {}, async (span) => {
      capturedSpan = currentSpan();
      assert.ok(capturedSpan !== null, 'currentSpan() should not be null inside withSpan');
      // The span returned by currentSpan() should behave like a Span
      assert.equal(typeof capturedSpan.setAttribute, 'function');
      assert.equal(typeof capturedSpan.end, 'function');
      return undefined;
    });

    // After withSpan resolves, context is gone
    assert.equal(currentSpan(), null);
    assert.ok(capturedSpan !== null);
  });
});

describe('currentContext', () => {
  it('returns null outside a span', () => {
    assert.equal(currentContext(), null);
  });

  it('returns context with span and tracer inside withSpan', async () => {
    const tracer = new MockTracer();
    await withSpan(tracer, 'ctx-test', {}, async () => {
      const ctx = currentContext();
      assert.ok(ctx !== null);
      assert.ok(ctx.span !== null);
      assert.ok(ctx.tracer === tracer);
      return undefined;
    });
  });
});

describe('withSpan — propagation', () => {
  it('makes span accessible in nested async calls', async () => {
    const tracer = new MockTracer();
    let innerSpan = null;

    async function innerWork(): Promise<void> {
      innerSpan = currentSpan();
    }

    await withSpan(tracer, 'parent', {}, async () => {
      await innerWork();
      return undefined;
    });

    assert.ok(innerSpan !== null, 'Inner async function should see the parent span');
  });

  it('applies initial attrs to span before calling fn', async () => {
    const tracer = new MockTracer();

    await withSpan(tracer, 'attr-test', { patientId: 'pid-1', model: 'haiku' }, async () => {
      return undefined;
    });

    const span = tracer.spans[0];
    assert.ok(span !== undefined, 'Span should be recorded');
    assert.equal(span.attributes['patientId'], 'pid-1');
    assert.equal(span.attributes['model'], 'haiku');
  });

  it('records ok status when fn succeeds', async () => {
    const tracer = new MockTracer();

    await withSpan(tracer, 'ok-span', {}, async () => 'done');

    const span = tracer.spans[0];
    assert.ok(span !== undefined);
    assert.equal(span.status, 'ok');
    assert.ok(span.ended);
  });

  it('records error status and rethrows when fn throws', async () => {
    const tracer = new MockTracer();

    await assert.rejects(
      () =>
        withSpan(tracer, 'err-span', {}, async () => {
          throw new Error('test error');
        }),
      /test error/,
    );

    const span = tracer.spans[0];
    assert.ok(span !== undefined);
    assert.equal(span.status, 'error');
    assert.ok(span.ended);
  });

  it('parent/child: nested withSpan sees its own span, not parent', async () => {
    const tracer = new MockTracer();
    let outerSpan: object | null = null;
    let innerSpan: object | null = null;

    await withSpan(tracer, 'outer', {}, async () => {
      outerSpan = currentSpan();
      await withSpan(tracer, 'inner', {}, async () => {
        innerSpan = currentSpan();
        return undefined;
      });
      return undefined;
    });

    assert.ok(outerSpan !== null);
    assert.ok(innerSpan !== null);
    // The inner span is a different object (different Span instance)
    assert.notEqual(outerSpan, innerSpan);
  });

  it('parent span is still active after child completes', async () => {
    const tracer = new MockTracer();
    let spanAfterChild: object | null = null;
    let spanDuringChild: object | null = null;

    await withSpan(tracer, 'outer', {}, async (parentSpan) => {
      await withSpan(tracer, 'inner', {}, async () => {
        spanDuringChild = currentSpan();
        return undefined;
      });
      spanAfterChild = currentSpan();
      // After inner resolves, the outer span should be restored
      assert.equal(spanAfterChild, parentSpan);
      return undefined;
    });

    // Both were captured
    assert.ok(spanDuringChild !== null);
    assert.ok(spanAfterChild !== null);
  });
});
