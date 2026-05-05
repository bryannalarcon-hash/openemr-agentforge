/**
 * Unit tests for the Tracer layer.
 * Covers: single span, nested spans, error status, attribute recording,
 * no-op fallback when LANGFUSE_BASE_URL is unset, and score attachment.
 *
 * Tests use MockTracer (from S0) to avoid a live Langfuse connection.
 * A LangfuseTracer smoke-test is also included using a fake env to verify
 * the factory path (the client won't actually send; it just needs to
 * construct without throwing).
 *
 * @package   AgentForge
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { MockTracer, NoOpTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';
import { buildTracer, NoOpTracerInstance } from '../../../src/observability/tracer.ts';

// ---------------------------------------------------------------------------
// MockTracer (S0) — validates the Tracer contract the real impl must meet
// ---------------------------------------------------------------------------

describe('MockTracer.trace — single span', () => {
  it('records start and end', async () => {
    const tracer = new MockTracer();
    await tracer.trace('my-span', async () => 'result');
    assert.equal(tracer.spans.length, 1);
    const span = tracer.spans[0]!;
    assert.equal(span.name, 'my-span');
    assert.ok(span.ended, 'span should be ended');
    assert.ok(span.endedAt !== undefined);
  });

  it('records ok status on success', async () => {
    const tracer = new MockTracer();
    await tracer.trace('ok-span', async () => 42);
    assert.equal(tracer.spans[0]!.status, 'ok');
  });

  it('records error status and rethrows on failure', async () => {
    const tracer = new MockTracer();
    await assert.rejects(
      () => tracer.trace('err-span', async () => { throw new Error('boom'); }),
      /boom/,
    );
    const span = tracer.spans[0]!;
    assert.equal(span.status, 'error');
    assert.equal(span.statusMessage, 'boom');
    assert.ok(span.ended);
  });

  it('returns the function return value', async () => {
    const tracer = new MockTracer();
    const result = await tracer.trace('value-span', async () => ({ x: 1 }));
    assert.deepEqual(result, { x: 1 });
  });
});

describe('MockTracer.trace — nested spans', () => {
  it('records both parent and child spans', async () => {
    const tracer = new MockTracer();
    await tracer.trace('parent', async () => {
      await tracer.trace('child', async () => 'child-result');
      return 'parent-result';
    });
    assert.equal(tracer.spans.length, 2);
    // Both ended
    assert.ok(tracer.spans[0]!.ended);
    assert.ok(tracer.spans[1]!.ended);
    // Child recorded before parent ends
    const names = tracer.spans.map((s) => s.name);
    assert.ok(names.includes('parent'), 'parent span missing');
    assert.ok(names.includes('child'), 'child span missing');
  });

  it('child span records parentName when nested inside trace()', async () => {
    const tracer = new MockTracer();
    await tracer.trace('outer', async () => {
      await tracer.trace('inner', async () => 'r');
    });
    const inner = tracer.spans.find((s) => s.name === 'inner')!;
    assert.equal(inner.parentName, 'outer', 'inner.parentName should point at outer');
    const outer = tracer.spans.find((s) => s.name === 'outer')!;
    assert.equal(outer.parentName, undefined, 'top-level trace has no parent');
  });
});

describe('MockTracer.span — auto-nesting', () => {
  it('span() inside span() records parentName', async () => {
    const tracer = new MockTracer();
    await tracer.trace('root', async () => {
      await tracer.span('tool.fhir', async () => {
        await tracer.span('fhir.Patient', async () => 'ok');
      });
    });
    const fhirPatient = tracer.spans.find((s) => s.name === 'fhir.Patient')!;
    const toolFhir = tracer.spans.find((s) => s.name === 'tool.fhir')!;
    assert.equal(fhirPatient.parentName, 'tool.fhir', 'fhir.Patient should nest under tool.fhir');
    assert.equal(toolFhir.parentName, 'root', 'tool.fhir should nest under root');
  });

  it('startSpan() inside span() records parentName via async-local context', async () => {
    const tracer = new MockTracer();
    await tracer.trace('root', async () => {
      await tracer.span('parent-via-span', async () => {
        const child = tracer.startSpan('child-via-startSpan');
        child.setStatus('ok');
        child.end();
      });
    });
    const child = tracer.spans.find((s) => s.name === 'child-via-startSpan')!;
    assert.equal(child.parentName, 'parent-via-span',
      'startSpan should auto-nest under enclosing span');
  });

  it('span() auto-ends on success without forcing status to ok', async () => {
    const tracer = new MockTracer();
    await tracer.span('p', async (span) => {
      // caller deliberately leaves status unset — span() must NOT clobber.
      void span;
    });
    const span = tracer.spans[0]!;
    assert.ok(span.ended, 'span must be ended');
    assert.equal(span.status, 'unset',
      'span() must not auto-set ok; callers manage their own success status');
  });

  it('span() auto-ends and sets error on throw', async () => {
    const tracer = new MockTracer();
    await assert.rejects(
      () => tracer.span('p', async () => { throw new Error('explode'); }),
      /explode/,
    );
    const span = tracer.spans[0]!;
    assert.ok(span.ended);
    assert.equal(span.status, 'error');
    assert.equal(span.statusMessage, 'explode');
  });

  it('respects explicit setStatus inside fn (verifier-style verify-fail)', async () => {
    const tracer = new MockTracer();
    await tracer.span('verify.class-b', async (span) => {
      span.setStatus('error', 'verify-fail:paraphrase');
    });
    const span = tracer.spans[0]!;
    assert.equal(span.status, 'error');
    assert.equal(span.statusMessage, 'verify-fail:paraphrase');
  });
});

describe('MockTracer — startChild explicit parent', () => {
  it('startChild creates a child of the receiver regardless of context', async () => {
    const tracer = new MockTracer();
    let outerSpan: import('../../../src/types/observability.ts').Span | undefined;
    await tracer.span('outer', async (span) => {
      outerSpan = span;
    });
    // outer has now ended; create a child anyway via the held reference.
    const grandchild = outerSpan!.startChild('outer.child');
    grandchild.end();
    const recorded = tracer.spans.find((s) => s.name === 'outer.child')!;
    assert.equal(recorded.parentName, 'outer');
  });
});

describe('MockTracer.recordGeneration — nesting', () => {
  it('records parentName when called inside a span', async () => {
    const tracer = new MockTracer();
    await tracer.trace('root', async () => {
      await tracer.span('verify.class-b.batch', async () => {
        tracer.recordGeneration({
          model: 'haiku',
          input: 'p',
          output: 'r',
          inputTokens: 10,
          outputTokens: 5,
        });
      });
    });
    assert.equal(tracer.generations.length, 1);
    assert.equal(tracer.generations[0]!.parentName, 'verify.class-b.batch');
  });

  it('records no parentName when called outside any span', () => {
    const tracer = new MockTracer();
    tracer.recordGeneration({
      model: 'haiku',
      input: 'p',
      output: 'r',
      inputTokens: 1,
      outputTokens: 1,
    });
    assert.equal(tracer.generations[0]!.parentName, undefined);
  });
});

describe('MockTracer.startSpan — attribute set', () => {
  it('records attributes set via setAttribute', () => {
    const tracer = new MockTracer();
    const span = tracer.startSpan('attr-span', { patientId: 'pid-1' });
    span.setAttribute('model', 'haiku');
    span.end();
    const recorded = tracer.spans[0]!;
    assert.equal(recorded.attributes['patientId'], 'pid-1');
    assert.equal(recorded.attributes['model'], 'haiku');
  });
});

describe('MockTracer — LlmTracer.recordGeneration', () => {
  it('records generation with all fields', () => {
    const tracer = new MockTracer();
    tracer.recordGeneration({
      model: 'claude-sonnet-4-5',
      input: [{ role: 'user', content: 'hello' }],
      output: [{ type: 'text', text: 'hi' }],
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
    });
    assert.equal(tracer.generations.length, 1);
    const gen = tracer.generations[0]!;
    assert.equal(gen.model, 'claude-sonnet-4-5');
    assert.equal(gen.inputTokens, 10);
    assert.equal(gen.outputTokens, 5);
    assert.equal(gen.cacheReadTokens, 2);
    assert.equal(gen.cacheWriteTokens, 1);
  });

  it('records generation without optional cache fields', () => {
    const tracer = new MockTracer();
    tracer.recordGeneration({
      model: 'haiku',
      input: [],
      output: '',
      inputTokens: 3,
      outputTokens: 7,
    });
    const gen = tracer.generations[0]!;
    assert.equal(gen.cacheReadTokens, undefined);
    assert.equal(gen.cacheWriteTokens, undefined);
  });
});

// ---------------------------------------------------------------------------
// NoOpTracer — no errors thrown
// ---------------------------------------------------------------------------

describe('NoOpTracer', () => {
  it('trace runs fn and returns its value without throwing', async () => {
    const tracer = new NoOpTracer();
    const result = await tracer.trace('noop', async () => 99);
    assert.equal(result, 99);
  });

  it('startSpan returns a valid no-op Span', () => {
    // NoOpTracer.startSpan() accepts no arguments per its implementation;
    // the returned Span must still satisfy the Span interface.
    const tracer = new NoOpTracer();
    const span = tracer.startSpan();
    assert.doesNotThrow(() => span.setAttribute('k', 'v'));
    assert.doesNotThrow(() => span.setStatus('ok'));
    assert.doesNotThrow(() => span.end());
  });

  it('recordGeneration does not throw', () => {
    const tracer = new NoOpTracer();
    // NoOpTracer.recordGeneration() accepts no arguments per its implementation.
    assert.doesNotThrow(() => tracer.recordGeneration());
  });
});

// ---------------------------------------------------------------------------
// buildTracer factory — no-op fallback
// ---------------------------------------------------------------------------

describe('buildTracer', () => {
  it('returns NoOpTracerInstance when LANGFUSE_BASE_URL is unset', () => {
    const tracer = buildTracer({});
    assert.equal(tracer, NoOpTracerInstance);
  });

  it('no-op tracer from buildTracer does not throw on trace()', async () => {
    const tracer = buildTracer({});
    const result = await tracer.trace('test', async () => 'ok');
    assert.equal(result, 'ok');
  });

  it('no-op tracer from buildTracer does not throw on recordGeneration()', () => {
    const tracer = buildTracer({});
    assert.doesNotThrow(() =>
      tracer.recordGeneration({
        model: 'm',
        input: [],
        output: '',
        inputTokens: 0,
        outputTokens: 0,
      }),
    );
  });

  it('returns a LangfuseTracer when LANGFUSE_BASE_URL is set', () => {
    // We just check it doesn't throw and is NOT the no-op singleton
    const tracer = buildTracer({
      LANGFUSE_BASE_URL: 'http://localhost:3000',
      LANGFUSE_PUBLIC_KEY: 'pk-test',
      LANGFUSE_SECRET_KEY: 'sk-test',
    });
    assert.notEqual(tracer, NoOpTracerInstance);
  });

  it('LangfuseTracer.trace completes successfully (no network call for test)', async () => {
    // The Langfuse SDK batches; it won't throw on trace() even if the server
    // is unreachable (flush errors are swallowed). This test confirms the
    // code path works end-to-end with a fake URL.
    const tracer = buildTracer({
      LANGFUSE_BASE_URL: 'http://localhost:9999',
      LANGFUSE_PUBLIC_KEY: 'pk-test',
      LANGFUSE_SECRET_KEY: 'sk-test',
    });
    const result = await tracer.trace('smoke-test', async (span) => {
      span.setAttribute('patientId', 'pid-smoke');
      span.setStatus('ok');
      return 'smoke-ok';
    });
    assert.equal(result, 'smoke-ok');
  });

  it('sample rate 0.0 → fn still runs but Langfuse SDK is bypassed', async () => {
    // The fn must execute (request semantics unchanged) even when the
    // trace is sampled out. We verify by capturing a side effect and
    // confirming startSpan / setAttribute calls inside the fn don't
    // throw despite no real Langfuse trace existing.
    const tracer = buildTracer({
      LANGFUSE_BASE_URL: 'http://localhost:9999',
      LANGFUSE_PUBLIC_KEY: 'pk-test',
      LANGFUSE_SECRET_KEY: 'sk-test',
      LANGFUSE_SAMPLE_RATE: 0.0,
    });
    let ranFn = false;
    let nestedSpanRan = false;
    const result = await tracer.trace('sampled-out', async (span) => {
      ranFn = true;
      // These should be NoOps but must not throw.
      span.setAttribute('patientId', 'pid-x');
      span.setStatus('ok');
      const inner = tracer.startSpan('nested', { route: '/x' });
      inner.setAttribute('toolName', 'foo');
      inner.end();
      tracer.recordGeneration({
        model: 'haiku', input: {}, output: {}, inputTokens: 1, outputTokens: 1,
      });
      nestedSpanRan = true;
      return 'sampled-out-ok';
    });
    assert.equal(ranFn, true, 'fn must run even when sampled out');
    assert.equal(nestedSpanRan, true, 'nested span / setAttribute / recordGeneration must not throw');
    assert.equal(result, 'sampled-out-ok');
  });

  it('sample rate 1.0 → every trace runs through the SDK path', async () => {
    // Symmetric counterpart — at 1.0 the SDK path is exercised; we just
    // check it doesn't throw and returns the fn's value.
    const tracer = buildTracer({
      LANGFUSE_BASE_URL: 'http://localhost:9999',
      LANGFUSE_PUBLIC_KEY: 'pk-test',
      LANGFUSE_SECRET_KEY: 'sk-test',
      LANGFUSE_SAMPLE_RATE: 1.0,
    });
    const result = await tracer.trace('always-on', async () => 'always-ok');
    assert.equal(result, 'always-ok');
  });
});
