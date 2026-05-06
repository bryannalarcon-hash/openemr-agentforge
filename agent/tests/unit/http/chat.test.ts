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

// ─────────────────────── W2 citation continuity (attachedDocs[]) tests
// These guard the contract that
//   1. attachedDocs[] in the request body produces a doc-context block
//      prepended to the user message — with an explicit citation
//      instruction so the LLM can emit class-document citations,
//   2. the citation guidance fires on EVERY turn (not just turn 1),
//   3. when the body omits attachedDocs[] we fall back to
//      ConversationState.acceptedDocIds from prior turns.

import type { ExtractionSessionStore, ExtractionResult } from '../../../src/extraction/types.ts';
import type { ConversationStore } from '../../../src/types/cache.ts';
import type { ConversationState } from '../../../src/types/conversation.ts';
import type { ConversationId } from '../../../src/types/ids.ts';

function makeMockSessionStore(extractions: Record<string, ExtractionResult>): ExtractionSessionStore {
  return {
    async get({ documentId }) {
      return extractions[documentId] ?? null;
    },
    async put() { /* noop */ },
    async clearConversation() { /* noop */ },
  };
}

function makeMockConversationStore(states: Record<string, ConversationState>): ConversationStore {
  return {
    async get(id) {
      return states[String(id)] ?? null;
    },
    async put(state) {
      states[String(state.id)] = state;
    },
    async touch() { /* noop */ },
  };
}

function buildWithStores(args: {
  sessionStore?: ExtractionSessionStore;
  conversationStore?: ConversationStore;
} = {}): { built: ReturnType<typeof buildServer>; orchestrator: MockOrchestrator } {
  const orchestrator = new MockOrchestrator();
  const built = buildServer({
    orchestrator,
    validateToken: async () => ({ userId: 'dr-chen', patientId: 'patient-elena-rivera' }),
    redis: okRedis,
    tokenSource: okTokenSource,
    defaultSiteId: 'site-default',
    ...(args.sessionStore ? { sessionStore: args.sessionStore } : {}),
    ...(args.conversationStore ? { conversationStore: args.conversationStore } : {}),
  });
  return { built, orchestrator };
}

test('chat: attachedDocs[] in body → orchestrator sees doc-context block AND citation instruction', async () => {
  const ext: ExtractionResult = {
    docType: 'lab_pdf',
    documentId: 'doc-123',
    data: { fields: [{ test_name: 'Hemoglobin', value: '14.5', unit: 'g/dL' }] },
    humanReviewed: true,
    tier: 'session',
  };
  const sessionStore = makeMockSessionStore({ 'doc-123': ext });
  const { built, orchestrator } = buildWithStores({ sessionStore });
  orchestrator.setTranscript(makePatientId('patient-elena-rivera'), [
    { type: 'final', answer: { answer: 'ok', citations: [], confidence: 'high' } },
  ]);

  await request(built.app)
    .post('/chat')
    .set('Authorization', 'Bearer tok')
    .send({
      patientId: 'patient-elena-rivera',
      message: 'What is the Hb?',
      conversationId: 'conv-citation-1',
      attachedDocs: [{ documentId: 'doc-123', docType: 'lab_pdf' }],
    });

  assert.equal(orchestrator.chatCalls.length, 1);
  const call = orchestrator.chatCalls[0]!;
  assert.match(call.userMessage, /Document attached to this conversation/);
  assert.match(call.userMessage, /Hemoglobin/);
  // The citation instruction must be present so the LLM knows to use
  // source_type='document' on follow-up turns.
  assert.match(call.userMessage, /source_type='document'/);
  assert.match(call.userMessage, /resource_id='doc-123'/);
  assert.match(call.userMessage, /quote_or_value/);
  // Doc-id is threaded into the orchestrator for state persistence.
  assert.deepEqual(call.attachedDocIds, ['doc-123']);
});

test('chat: empty body attachedDocs but state.acceptedDocIds set → recovers doc context', async () => {
  // Simulates page refresh: panel.js's in-memory map died, so the
  // request body's attachedDocs[] is empty. ConversationStore still has
  // the prior turns' acceptedDocIds. The recovery path must fire.
  const ext: ExtractionResult = {
    docType: 'lab_pdf',
    documentId: 'doc-recover',
    data: { fields: [{ test_name: 'A1C', value: '7.2', unit: '%' }] },
    humanReviewed: true,
    tier: 'session',
  };
  const sessionStore = makeMockSessionStore({ 'doc-recover': ext });
  const persistedState: ConversationState = {
    id: 'conv-recover-1' as ConversationId,
    patientId: makePatientId('patient-elena-rivera'),
    userId: 'dr-chen' as ConversationState['userId'],
    siteId: 'site-default' as ConversationState['siteId'],
    messages: [],
    toolCalls: [],
    startedAt: new Date().toISOString(),
    lastActivityAt: new Date().toISOString(),
    ttlExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    acceptedDocIds: ['doc-recover'],
  };
  const conversationStore = makeMockConversationStore({ 'conv-recover-1': persistedState });
  const { built, orchestrator } = buildWithStores({ sessionStore, conversationStore });
  orchestrator.setTranscript(makePatientId('patient-elena-rivera'), [
    { type: 'final', answer: { answer: 'ok', citations: [], confidence: 'high' } },
  ]);

  await request(built.app)
    .post('/chat')
    .set('Authorization', 'Bearer tok')
    .send({
      patientId: 'patient-elena-rivera',
      message: 'What about that A1C?',
      conversationId: 'conv-recover-1',
      // NO attachedDocs[] in body — simulating panel.js refresh-amnesia.
    });

  assert.equal(orchestrator.chatCalls.length, 1);
  const call = orchestrator.chatCalls[0]!;
  assert.match(call.userMessage, /Document attached to this conversation/);
  assert.match(call.userMessage, /A1C/);
  assert.match(call.userMessage, /source_type='document'/);
  // Must thread the recovered id into the orchestrator so it gets re-persisted.
  assert.deepEqual(call.attachedDocIds, ['doc-recover']);
});

test('chat: no sessionStore wired → chat still works without doc context (backward compat)', async () => {
  const { built, orchestrator } = build();
  orchestrator.setTranscript(makePatientId('patient-elena-rivera'), [
    { type: 'final', answer: { answer: 'ok', citations: [], confidence: 'high' } },
  ]);
  const res = await request(built.app)
    .post('/chat')
    .set('Authorization', 'Bearer tok')
    .send({
      patientId: 'patient-elena-rivera',
      message: 'hi',
      attachedDocs: [{ documentId: 'doc-x', docType: 'lab_pdf' }],
    });
  assert.equal(res.status, 200);
  assert.equal(orchestrator.chatCalls.length, 1);
  // Without a sessionStore wired, the message stays raw — no doc block prepended.
  assert.equal(orchestrator.chatCalls[0]!.userMessage, 'hi');
});
