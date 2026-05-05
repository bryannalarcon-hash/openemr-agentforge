/**
 * Unit test for the tracing middleware — verifies a span is opened per
 * request with the documented attributes and ended on response finish.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import express from 'express';
import request from 'supertest';

import { buildAuthMiddleware } from '../../../src/http/middleware/auth.ts';
import { buildTracingMiddleware } from '../../../src/http/middleware/tracing.ts';
import type { Span, Tracer } from '../../../src/types/observability.ts';

interface RecordedSpan {
  name: string;
  attrs: Record<string, unknown>;
  status?: { status: 'ok' | 'error'; message?: string };
  ended: boolean;
}

class RecordingTracer implements Tracer {
  public readonly spans: RecordedSpan[] = [];
  startSpan(name: string, attrs: Record<string, unknown> = {}): Span {
    const record: RecordedSpan = { name, attrs: { ...attrs }, ended: false };
    this.spans.push(record);
    const self = this;
    return {
      setAttribute(key, value) { record.attrs[key] = value; },
      setStatus(status, message) { record.status = { status, message }; },
      startChild(childName, childAttrs = {}) { return self.startSpan(childName, childAttrs); },
      end() { record.ended = true; },
    };
  }
  async trace<T>(_name: string, fn: (span: Span) => Promise<T>): Promise<T> {
    // Mirror LangfuseTracer.trace contract: ends the span after fn settles
    // (or throws). The middleware relies on this to mark spans as ended.
    const record = this.spans[this.spans.length - 1];
    const span = this.startSpan(_name, {});
    try {
      return await fn(span);
    } finally {
      span.end();
      void record;
    }
  }
  async span<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T> {
    return this.trace(name, fn);
  }
}

test('tracing: span opened per request with {userId, patientId, route}; ended on finish', async () => {
  const tracer = new RecordingTracer();
  const app = express();
  app.use(express.json());
  // Mount tracing BEFORE auth so the trace is the root, and auth attaches
  // principal IDs to the span via req.span.setAttribute.
  app.use(buildTracingMiddleware({ tracer }));
  app.use(buildAuthMiddleware({
    validateToken: async () => ({ userId: 'dr-chen', patientId: 'patient-elena-rivera' }),
  }));
  app.get('/whatever', (_req, res) => {
    res.json({ ok: true });
  });

  const res = await request(app).get('/whatever').set('Authorization', 'Bearer t');
  assert.equal(res.status, 200);
  assert.equal(tracer.spans.length, 1);
  const span = tracer.spans[0]!;
  assert.equal(span.attrs['route'], '/whatever');
  assert.equal(span.attrs['method'], 'GET');
  assert.equal(span.attrs['userId'], 'dr-chen');
  assert.equal(span.attrs['patientId'], 'patient-elena-rivera');
  assert.equal(span.status?.status, 'ok');
  assert.equal(span.ended, true);
});

test('tracing: 5xx response sets span status to error', async () => {
  const tracer = new RecordingTracer();
  const app = express();
  app.use(express.json());
  app.use(buildTracingMiddleware({ tracer }));
  app.use(buildAuthMiddleware({
    validateToken: async () => ({ userId: 'dr-chen' }),
  }));
  app.get('/boom', (_req, res) => {
    res.status(500).json({ error: 'boom' });
  });

  const res = await request(app).get('/boom').set('Authorization', 'Bearer t');
  assert.equal(res.status, 500);
  assert.equal(tracer.spans[0]?.status?.status, 'error');
  assert.match(tracer.spans[0]?.status?.message ?? '', /^http_500$/);
});
