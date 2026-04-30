/**
 * Unit tests for `POST /chat` SSE streaming.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { test } from 'node:test';

import request from 'supertest';

import { MockOrchestrator } from '../../../src/fixtures/mocks/mock-orchestrator.ts';
import { buildServer } from '../../../src/http/server.ts';
import type { RedisProbe } from '../../../src/http/routes/health.ts';
import { ForbiddenError } from '../../../src/types/errors.ts';
import type { TokenSource } from '../../../src/types/oauth.ts';
import type { OrchestratorEvent } from '../../../src/types/orchestrator.ts';
import { patientId as makePatientId } from '../../../src/types/ids.ts';

const okRedis: RedisProbe = { async ping() { return 'PONG'; } };
const okTokenSource: TokenSource = {
  async getSystemToken() {
    return { access_token: 'sys', expires_at: new Date(Date.now() + 60_000).toISOString(), scopes: [] };
  },
  async refreshUserToken(t) { return t; },
};

function build(orchestrator = new MockOrchestrator()) {
  const built = buildServer({
    orchestrator,
    validateToken: async () => ({ userId: 'dr-chen', patientId: 'patient-elena-rivera' }),
    redis: okRedis,
    tokenSource: okTokenSource,
    defaultSiteId: 'site-default',
  });
  return { built, orchestrator };
}

/** Parse the SSE wire format into a list of decoded events. */
function parseSse(payload: string): OrchestratorEvent[] {
  const events: OrchestratorEvent[] = [];
  for (const block of payload.split('\n\n')) {
    const trimmed = block.trim();
    if (trimmed.length === 0) continue;
    const lines = trimmed.split('\n').filter((l) => l.startsWith('data:'));
    for (const line of lines) {
      const json = line.slice('data:'.length).trim();
      if (json.length === 0) continue;
      events.push(JSON.parse(json) as OrchestratorEvent);
    }
  }
  return events;
}

test('chat: happy path streams events as SSE and terminates on `final`', async () => {
  const { built, orchestrator } = build();
  orchestrator.setTranscript(makePatientId('patient-elena-rivera'), [
    { type: 'token', text: 'Hello ' },
    { type: 'token', text: 'world' },
    { type: 'final', answer: { answer: 'done', citations: [], confidence: 'high' } },
  ]);

  const res = await request(built.app)
    .post('/chat')
    .set('Authorization', 'Bearer tok')
    .set('Content-Type', 'application/json')
    .send({ patientId: 'patient-elena-rivera', message: 'hi' })
    .buffer(true)
    .parse((response, callback) => {
      let buf = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { buf += chunk; });
      response.on('end', () => callback(null, buf));
    });

  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'text/event-stream');
  assert.equal(res.headers['cache-control'], 'no-cache');
  assert.equal(res.headers['connection'], 'keep-alive');

  const events = parseSse(res.body as string);
  assert.equal(events.length, 3);
  assert.equal(events[0]?.type, 'token');
  assert.equal(events[2]?.type, 'final');
});

test('chat: terminates on `stop` event', async () => {
  const { built, orchestrator } = build();
  orchestrator.setTranscript(makePatientId('patient-elena-rivera'), [
    { type: 'token', text: 'partial' },
    { type: 'stop', reason: 'budget_exceeded' },
    { type: 'token', text: 'should-not-appear' },
  ]);
  const res = await request(built.app)
    .post('/chat')
    .set('Authorization', 'Bearer tok')
    .send({ patientId: 'patient-elena-rivera', message: 'hi' })
    .buffer(true)
    .parse((response, callback) => {
      let buf = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { buf += chunk; });
      response.on('end', () => callback(null, buf));
    });
  const events = parseSse(res.body as string);
  assert.equal(events.length, 2, 'must stop after `stop` event, dropping any subsequent events');
  assert.equal(events[1]?.type, 'stop');
});

test('chat: ACL denial inside orchestrator → 403 (no SSE stream started)', async () => {
  const orchestrator = new MockOrchestrator();
  // Throw synchronously from chat() — the route should see it during the
  // initial `iterator.next()` peek and forward to the error handler.
  orchestrator.chat = () => {
    return (async function* () {
      throw new ForbiddenError('ACL deny on patient-elena-rivera');
      yield { type: 'stop', reason: 'never' } as OrchestratorEvent;
    })();
  };
  const { built } = build(orchestrator);
  const res = await request(built.app)
    .post('/chat')
    .set('Authorization', 'Bearer tok')
    .send({ patientId: 'patient-elena-rivera', message: 'hi' });
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'forbidden');
  // Crucially: the upstream message must NOT leak.
  assert.ok(!JSON.stringify(res.body).includes('patient-elena-rivera'));
});

test('chat: client disconnect mid-stream cancels orchestrator iteration', async () => {
  const orchestrator = new MockOrchestrator();
  let yieldedAfterDisconnect = 0;
  let returned = false;
  // Long-running generator that emits forever until cancelled. We track
  // both `yields` and `return()` calls to assert cancellation.
  orchestrator.chat = () => {
    return (async function* () {
      try {
        for (let i = 0; i < 1_000; i++) {
          await new Promise((r) => setTimeout(r, 5));
          yield { type: 'token', text: `t${i}` } as OrchestratorEvent;
          if (i > 5) yieldedAfterDisconnect += 1;
        }
        yield { type: 'final', answer: { answer: 'never', citations: [], confidence: 'low' } } as OrchestratorEvent;
      } finally {
        returned = true;
      }
    })();
  };
  const { built } = build(orchestrator);

  // Boot a real http listener so we can hard-abort the connection
  // mid-stream — supertest's .end() / .abort() doesn't reliably trigger
  // `req.on('close')` on the server side.
  const server = await built.listen(0);
  try {
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/chat',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
        },
        (res) => {
          let chunks = 0;
          res.on('data', () => {
            chunks += 1;
            if (chunks >= 1) {
              // Got a frame — abort the connection from the client side.
              req.destroy();
              setTimeout(resolve, 200);
            }
          });
          res.on('end', () => resolve());
        },
      );
      req.on('error', () => resolve());
      req.write(JSON.stringify({ patientId: 'patient-elena-rivera', message: 'hi' }));
      req.end();
    });
    // Give the server's `close` handler one more tick to run.
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(returned, 'expected orchestrator generator to receive return() signal on client disconnect');
    const beforeStop = yieldedAfterDisconnect;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      yieldedAfterDisconnect,
      beforeStop,
      'orchestrator must stop yielding after client disconnect',
    );
  } finally {
    await built.close(server);
  }
});

test('chat: missing `message` → 400', async () => {
  const { built } = build();
  const res = await request(built.app)
    .post('/chat')
    .set('Authorization', 'Bearer tok')
    .send({ patientId: 'patient-elena-rivera' });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'message_required');
});
