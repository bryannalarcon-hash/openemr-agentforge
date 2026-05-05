/**
 * S11 HTTP API eval runner — `npm run eval:http` entry point.
 *
 * Loads every JSON case under `tests/eval/http/cases/`, dispatches by
 * `scenario`, and asserts on the PRD §6 S11 acceptance criteria. Every
 * case wires `buildServer` against deterministic stubs so the run is
 * fully hermetic (no real Redis, no real OpenEMR, no live HTTP listener).
 *
 * Exit code:
 *   0 — every case passed.
 *   1 — at least one case failed.
 *
 * @package   AgentForge
 */

import { readFileSync, readdirSync } from 'node:fs';
import * as http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import request from 'supertest';

import { MockOrchestrator } from '../../../src/fixtures/mocks/mock-orchestrator.ts';
import type { RedisProbe } from '../../../src/http/routes/health.ts';
import { buildServer, type BuildServerDeps } from '../../../src/http/server.ts';
import { ForbiddenError } from '../../../src/types/errors.ts';
import type { TokenSource } from '../../../src/types/oauth.ts';
import type { OrchestratorEvent } from '../../../src/types/orchestrator.ts';
import { patientId as makePatientId } from '../../../src/types/ids.ts';
import type { Span, Tracer } from '../../../src/types/observability.ts';

interface BaseCase {
  id: string;
  description: string;
  scenario: string;
  // Common knobs:
  authHeader?: string;
  validateTokenBehavior?: 'ok' | 'throw' | 'expired' | 'malformed';
  patientId?: string;
  appointmentId?: string;
  message?: string;
  redisStatus?: 'ok' | 'down';
  systemTokenStatus?: 'ok' | 'unmintable';
  orchestratorBehavior?: 'happy' | 'forbidden' | 'long-stream' | 'stop-mid' | 'briefing-cached' | 'briefing-fresh';
  expectedStatus?: number;
  expectedBody?: Record<string, unknown>;
  expectedSseEventCount?: number;
  expectedSseLastType?: 'final' | 'stop';
  expectSpanAttributes?: { userId?: string; patientId?: string; route?: string };
}

interface CaseResult {
  id: string;
  scenario: string;
  pass: boolean;
  durationMs: number;
  detail?: string;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES_DIR = resolve(HERE, 'cases');

function loadCases(): BaseCase[] {
  const files = readdirSync(CASES_DIR).filter((f) => f.endsWith('.json')).sort();
  return files.map((f) => JSON.parse(readFileSync(join(CASES_DIR, f), 'utf8')) as BaseCase);
}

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
  async trace<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T> {
    // Mirror the production Tracer contract: span.end() is called when fn()
    // resolves (or throws). Without this, span.ended stays false forever and
    // the tracing-attrs assertion (which expects the production middleware to
    // end the span on res.on('finish')) trips.
    const span = this.startSpan(name, {});
    try {
      const result = await fn(span);
      return result;
    } finally {
      span.end();
    }
  }
  async span<T>(name: string, fn: (span: Span) => Promise<T>): Promise<T> {
    return this.trace(name, fn);
  }
}

interface Wired {
  built: ReturnType<typeof buildServer>;
  orchestrator: MockOrchestrator;
  tracer: RecordingTracer;
}

function wire(c: BaseCase): Wired {
  const tracer = new RecordingTracer();
  const orchestrator = new MockOrchestrator();

  // Configure orchestrator behavior.
  switch (c.orchestratorBehavior) {
    case 'forbidden': {
      orchestrator.chat = () => (async function* () {
        throw new ForbiddenError('ACL deny');
        yield { type: 'stop', reason: 'never' } as OrchestratorEvent;
      })();
      orchestrator.briefing = async () => { throw new ForbiddenError('ACL deny'); };
      break;
    }
    case 'stop-mid': {
      orchestrator.setTranscript(makePatientId(c.patientId ?? 'patient-elena-rivera'), [
        { type: 'token', text: 'partial' },
        { type: 'stop', reason: 'budget_exceeded' },
        { type: 'token', text: 'should-not-stream' },
      ]);
      break;
    }
    case 'long-stream': {
      // Synthesize many tokens followed by `final`.
      const events: OrchestratorEvent[] = [];
      for (let i = 0; i < 5; i++) events.push({ type: 'token', text: `t${i}` });
      events.push({ type: 'final', answer: { answer: 'done', citations: [], confidence: 'medium' } });
      orchestrator.setTranscript(makePatientId(c.patientId ?? 'patient-elena-rivera'), events);
      break;
    }
    case 'briefing-cached': {
      orchestrator.setBriefing(makePatientId(c.patientId ?? 'patient-elena-rivera'), {
        answer: 'cached briefing',
        citations: [{ resourceType: 'Condition', resourceId: 'cond-1', claim: 'cached' }],
        confidence: 'high',
      });
      break;
    }
    // happy / briefing-fresh / undefined → defaults
  }

  const redis: RedisProbe = {
    async ping() {
      if (c.redisStatus === 'down') throw new Error('ECONNREFUSED');
      return 'PONG';
    },
  };
  const tokenSource: TokenSource = {
    async getSystemToken() {
      if (c.systemTokenStatus === 'unmintable') throw new Error('OpenEMR down');
      return { access_token: 'sys', expires_at: new Date(Date.now() + 60_000).toISOString(), scopes: [] };
    },
    async refreshUserToken(t) { return t; },
  };

  const validateToken: BuildServerDeps['validateToken'] = async () => {
    switch (c.validateTokenBehavior) {
      case 'throw':
      case 'expired':
        throw new Error('token rejected');
      case 'malformed':
        return { userId: '' };
      case 'ok':
      default:
        return { userId: 'dr-chen', patientId: c.patientId ?? 'patient-elena-rivera' };
    }
  };

  const built = buildServer({
    orchestrator,
    tracer,
    validateToken,
    redis,
    tokenSource,
    defaultSiteId: 'site-default',
  });
  return { built, orchestrator, tracer };
}

function expect(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function parseSse(payload: string): OrchestratorEvent[] {
  const events: OrchestratorEvent[] = [];
  for (const block of payload.split('\n\n')) {
    const trimmed = block.trim();
    if (trimmed.length === 0) continue;
    for (const line of trimmed.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const json = line.slice('data:'.length).trim();
      if (json.length === 0) continue;
      events.push(JSON.parse(json) as OrchestratorEvent);
    }
  }
  return events;
}

// ---------------------------------------------------------------------------
// Scenario implementations
// ---------------------------------------------------------------------------

async function scenarioAuthMissing(c: BaseCase): Promise<void> {
  const { built } = wire(c);
  const res = await request(built.app).get('/briefing/patient-elena-rivera/appt-1');
  expect(res.status === (c.expectedStatus ?? 401), `expected ${c.expectedStatus ?? 401}, got ${res.status}`);
}

async function scenarioAuthInvalid(c: BaseCase): Promise<void> {
  const { built } = wire(c);
  const res = await request(built.app)
    .get('/briefing/patient-elena-rivera/appt-1')
    .set('Authorization', c.authHeader ?? 'Bearer invalid');
  expect(res.status === (c.expectedStatus ?? 401), `expected ${c.expectedStatus ?? 401}, got ${res.status}`);
}

async function scenarioAuthValid(c: BaseCase): Promise<void> {
  const { built } = wire(c);
  const res = await request(built.app)
    .get('/briefing/patient-elena-rivera/appt-1')
    .set('Authorization', 'Bearer good');
  expect(res.status === (c.expectedStatus ?? 200), `expected ${c.expectedStatus ?? 200}, got ${res.status}`);
}

async function scenarioChatHappy(c: BaseCase): Promise<void> {
  const { built } = wire(c);
  const res = await request(built.app)
    .post('/chat')
    .set('Authorization', 'Bearer good')
    .send({ patientId: c.patientId ?? 'patient-elena-rivera', message: c.message ?? 'hello' })
    .buffer(true)
    .parse((response, callback) => {
      let buf = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { buf += chunk; });
      response.on('end', () => callback(null, buf));
    });
  expect(res.status === 200, `expected 200, got ${res.status}`);
  expect(res.headers['content-type'] === 'text/event-stream', `expected SSE content-type, got ${res.headers['content-type']}`);
  const events = parseSse(res.body as string);
  if (c.expectedSseEventCount !== undefined) {
    expect(events.length === c.expectedSseEventCount, `expected ${c.expectedSseEventCount} events, got ${events.length}`);
  }
  if (c.expectedSseLastType !== undefined) {
    const last = events[events.length - 1];
    expect(last?.type === c.expectedSseLastType, `expected last event type ${c.expectedSseLastType}, got ${last?.type}`);
  }
}

async function scenarioChatStopMid(c: BaseCase): Promise<void> {
  const { built } = wire(c);
  const res = await request(built.app)
    .post('/chat')
    .set('Authorization', 'Bearer good')
    .send({ patientId: c.patientId ?? 'patient-elena-rivera', message: c.message ?? 'hello' })
    .buffer(true)
    .parse((response, callback) => {
      let buf = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { buf += chunk; });
      response.on('end', () => callback(null, buf));
    });
  const events = parseSse(res.body as string);
  expect(events.length === 2, `expected stream to terminate after stop event (2 events), got ${events.length}`);
  expect(events[1]?.type === 'stop', `expected last event type=stop, got ${events[1]?.type}`);
}

async function scenarioChatForbidden(c: BaseCase): Promise<void> {
  const { built } = wire(c);
  const res = await request(built.app)
    .post('/chat')
    .set('Authorization', 'Bearer good')
    .send({ patientId: c.patientId ?? 'patient-elena-rivera', message: c.message ?? 'hello' });
  expect(res.status === 403, `expected 403 on ACL deny, got ${res.status}`);
  expect(res.body.error === 'forbidden', `expected error=forbidden, got ${JSON.stringify(res.body)}`);
}

async function scenarioChatClientDisconnect(c: BaseCase): Promise<void> {
  const { built, orchestrator } = wire(c);
  const flags = { returned: false };
  // Override with a long-running generator that signals via finally.
  orchestrator.chat = () => (async function* () {
    try {
      for (let i = 0; i < 200; i++) {
        await new Promise((r) => setTimeout(r, 10));
        yield { type: 'token', text: `t${i}` } as OrchestratorEvent;
      }
      yield { type: 'final', answer: { answer: 'never', citations: [], confidence: 'low' } } as OrchestratorEvent;
    } finally {
      flags.returned = true;
    }
  })();

  const server = await built.listen(0);
  try {
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1', port, method: 'POST', path: '/chat',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer good' },
        },
        (res) => {
          let chunks = 0;
          res.on('data', () => {
            chunks += 1;
            if (chunks >= 1) {
              req.destroy();
              setTimeout(resolve, 200);
            }
          });
          res.on('end', () => resolve());
        },
      );
      req.on('error', () => resolve());
      req.write(JSON.stringify({ patientId: c.patientId ?? 'patient-elena-rivera', message: 'hi' }));
      req.end();
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(flags.returned, 'expected orchestrator generator to receive return() signal on client disconnect');
  } finally {
    await built.close(server);
  }
}

async function scenarioBriefing(c: BaseCase): Promise<void> {
  const { built } = wire(c);
  const res = await request(built.app)
    .get(`/briefing/${c.patientId ?? 'patient-elena-rivera'}/${c.appointmentId ?? 'appt-1'}`)
    .set('Authorization', 'Bearer good');
  expect(res.status === (c.expectedStatus ?? 200), `expected ${c.expectedStatus ?? 200}, got ${res.status}`);
  if (c.orchestratorBehavior === 'briefing-cached') {
    expect(res.body.answer === 'cached briefing', `expected cached body, got ${JSON.stringify(res.body)}`);
  }
  if (c.orchestratorBehavior === 'briefing-fresh' || c.orchestratorBehavior === undefined) {
    expect(typeof res.body.answer === 'string' && res.body.answer.length > 0, 'expected non-empty fresh answer');
    expect(Array.isArray(res.body.citations), 'expected citations array');
  }
}

async function scenarioBriefingForbidden(c: BaseCase): Promise<void> {
  const { built } = wire(c);
  const res = await request(built.app)
    .get(`/briefing/${c.patientId ?? 'patient-elena-rivera'}/${c.appointmentId ?? 'appt-1'}`)
    .set('Authorization', 'Bearer good');
  expect(res.status === 403, `expected 403 on ACL deny, got ${res.status}`);
}

async function scenarioHealth(c: BaseCase): Promise<void> {
  const { built } = wire(c);
  const res = await request(built.app).get('/health');
  expect(res.status === 200, `expected 200 from /health regardless of subsystem health, got ${res.status}`);
}

async function scenarioReady(c: BaseCase): Promise<void> {
  const { built } = wire(c);
  const res = await request(built.app).get('/ready');
  const expected = c.expectedStatus ?? (c.redisStatus === 'down' || c.systemTokenStatus === 'unmintable' ? 503 : 200);
  expect(res.status === expected, `expected ${expected} from /ready, got ${res.status}`);
}

async function scenarioTracingAttrs(c: BaseCase): Promise<void> {
  const { built, tracer } = wire(c);
  const res = await request(built.app)
    .get(`/briefing/${c.patientId ?? 'patient-elena-rivera'}/${c.appointmentId ?? 'appt-1'}`)
    .set('Authorization', 'Bearer good');
  expect(res.status === 200, `setup expected 200 briefing, got ${res.status}`);
  // Wait for the tracing middleware's `res.on('finish')` → trace fn
  // resolution → `span.end()` chain to settle. supertest resolves once
  // the response body is fully read, but `span.end()` happens 2 awaits
  // past that (Promise resolves → fn returns → finally runs). Poll for
  // ended=true rather than relying on a fixed sleep.
  for (let i = 0; i < 50; i += 1) {
    if (tracer.spans[0]?.ended === true) break;
    await new Promise((r) => setImmediate(r));
  }
  expect(tracer.spans.length === 1, `expected exactly 1 span, got ${tracer.spans.length}`);
  const span = tracer.spans[0]!;
  const expected = c.expectSpanAttributes ?? {};
  if (expected.route !== undefined) expect(span.attrs['route'] === expected.route, `expected route=${expected.route}, got ${String(span.attrs['route'])}`);
  if (expected.userId !== undefined) expect(span.attrs['userId'] === expected.userId, `expected userId=${expected.userId}, got ${String(span.attrs['userId'])}`);
  if (expected.patientId !== undefined) expect(span.attrs['patientId'] === expected.patientId, `expected patientId=${expected.patientId}, got ${String(span.attrs['patientId'])}`);
  expect(span.ended === true, 'expected span to be ended on response finish');
}

const SCENARIOS: Record<string, (c: BaseCase) => Promise<void>> = {
  'auth-missing': scenarioAuthMissing,
  'auth-invalid': scenarioAuthInvalid,
  'auth-valid': scenarioAuthValid,
  'auth-expired': scenarioAuthInvalid,
  'chat-happy': scenarioChatHappy,
  'chat-stop-mid': scenarioChatStopMid,
  'chat-forbidden': scenarioChatForbidden,
  'chat-disconnect': scenarioChatClientDisconnect,
  'briefing-cache-hit': scenarioBriefing,
  'briefing-cache-miss': scenarioBriefing,
  'briefing-forbidden': scenarioBriefingForbidden,
  'health': scenarioHealth,
  'ready-ok': scenarioReady,
  'ready-redis-down': scenarioReady,
  'ready-token-down': scenarioReady,
  'tracing-attrs': scenarioTracingAttrs,
};

async function runOne(c: BaseCase): Promise<CaseResult> {
  const fn = SCENARIOS[c.scenario];
  const started = Date.now();
  if (!fn) {
    return { id: c.id, scenario: c.scenario, pass: false, durationMs: Date.now() - started, detail: `Unknown scenario: ${c.scenario}` };
  }
  try {
    await fn(c);
    return { id: c.id, scenario: c.scenario, pass: true, durationMs: Date.now() - started };
  } catch (err) {
    return { id: c.id, scenario: c.scenario, pass: false, durationMs: Date.now() - started, detail: err instanceof Error ? (err.stack ?? err.message) : String(err) };
  }
}

function summarize(results: CaseResult[]): { total: number; passed: number; failed: number } {
  return results.reduce(
    (acc, r) => ({ total: acc.total + 1, passed: acc.passed + (r.pass ? 1 : 0), failed: acc.failed + (r.pass ? 0 : 1) }),
    { total: 0, passed: 0, failed: 0 },
  );
}

function report(results: CaseResult[]): void {
  process.stdout.write('\n=== eval:http report ===\n');
  for (const r of results) {
    const tag = r.pass ? 'PASS' : 'FAIL';
    process.stdout.write(`  [${tag}] ${r.id} (${r.scenario}, ${r.durationMs}ms)\n`);
    if (!r.pass && r.detail !== undefined) {
      const indented = r.detail.split('\n').map((l) => `         ${l}`).join('\n');
      process.stdout.write(`${indented}\n`);
    }
  }
  const summary = summarize(results);
  process.stdout.write(`\nTotal: ${summary.total}  Passed: ${summary.passed}  Failed: ${summary.failed}\n`);
}

async function main(): Promise<void> {
  const cases = loadCases();
  const results: CaseResult[] = [];
  for (const c of cases) {
    results.push(await runOne(c));
  }
  report(results);
  process.exit(summarize(results).failed === 0 ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(`eval:http crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
