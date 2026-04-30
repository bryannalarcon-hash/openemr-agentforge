/**
 * S10 Pre-warm Worker eval runner — `npm run eval:prewarm` entry point.
 *
 * Loads every JSON case under `tests/eval/prewarm/cases/`, dispatches by
 * `scenario`, and asserts on the PRD §6 S10 acceptance criteria. Every
 * case runs against an isolated `ioredis-mock` BundleCache and an
 * in-memory MockSummaryCache + MockOrchestrator + MockFhirClient so the
 * eval is fully hermetic (no real Redis, no network, no LLM).
 *
 * Exit code:
 *   0  — every case passed.
 *   1  — at least one case failed (non-zero in CI).
 *
 * @package   AgentForge
 */

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RedisBundleCache } from '../../../src/cache/bundle-cache.ts';
import { createInMemoryRedisClient } from '../../../src/cache/redis-client.ts';
import { projectBundle } from '../../../src/fixtures/mocks/mock-patient-context-loader.ts';
import { MockFhirClient } from '../../../src/fixtures/mocks/mock-fhir-client.ts';
import { MockOrchestrator } from '../../../src/fixtures/mocks/mock-orchestrator.ts';
import { MockSummaryCache } from '../../../src/fixtures/mocks/mock-summary-cache.ts';
import { MockTokenSource } from '../../../src/fixtures/mocks/mock-token-source.ts';
import { NoOpTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';
import {
  DefaultPrewarmWorker,
  appointmentSearchParams,
  encounterSearchParams,
} from '../../../src/prewarm/index.ts';
import {
  appointmentId,
  patientId,
  siteId,
  userId,
} from '../../../src/types/ids.ts';
import type { RawBundle } from '../../../src/types/fhir.ts';

const FROZEN_NOW = new Date('2026-04-30T10:00:00.000Z');
const SITE = siteId('site-default');

interface BaseCase {
  id: string;
  description: string;
  scenario: string;
  appointments?: unknown[];
  encounters?: unknown[];
  appointmentCount?: number;
  patientId?: string;
  appointmentId?: string;
  practitionerId?: string;
  status?: string;
  expectedSearchCalls?: number;
  expectedAppointmentParams?: Record<string, string>;
  expectedEncounterParams?: Record<string, string>;
  expectedFirstTickWarmed?: number;
  expectedSecondTickAtLeast?: number;
  expectedMaxInFlight?: number;
  expectedSystemToken?: string;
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

function expect(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function bundleOf(...resources: unknown[]): RawBundle {
  return {
    resourceType: 'Bundle',
    type: 'searchset',
    total: resources.length,
    entry: resources.map((r) => ({ resource: r })),
  };
}

function makeAppointmentResource(
  apptIdValue: string,
  patientFixtureId: string,
  status: string = 'booked',
  practitionerSuffix: string = 'prac-anand',
  startMs: number = FROZEN_NOW.getTime() + 5 * 60 * 1000,
): unknown {
  return {
    resourceType: 'Appointment',
    id: apptIdValue,
    status,
    start: new Date(startMs).toISOString(),
    participant: [
      { actor: { reference: `Patient/${patientFixtureId}` } },
      { actor: { reference: `Practitioner/${practitionerSuffix}` } },
    ],
  };
}

interface Wired {
  redis: ReturnType<typeof createInMemoryRedisClient>;
  bundleCache: RedisBundleCache;
  summaryCache: MockSummaryCache;
  fhir: MockFhirClient;
  tokens: MockTokenSource;
  orchestrator: MockOrchestrator;
  worker: DefaultPrewarmWorker;
}

function wire(opts: {
  appointments?: unknown[];
  encounters?: unknown[];
  fetchDelayMs?: number;
  patientFetchHandler?: (pid: string, token: string) => Promise<RawBundle>;
}): Wired {
  const fhir = new MockFhirClient();
  const tokens = new MockTokenSource();
  const summaryCache = new MockSummaryCache();
  const redis = createInMemoryRedisClient();
  const bundleCache = new RedisBundleCache(redis);
  const orchestrator = new MockOrchestrator();
  const tracer = new NoOpTracer();

  const appointments = opts.appointments ?? [];
  const encounters = opts.encounters ?? [];

  fhir.search = async (resourceType, params, token) => {
    fhir.calls.push({ method: 'search', args: [resourceType, params, token] });
    if (resourceType === 'Appointment') return bundleOf(...appointments);
    if (resourceType === 'Encounter') return bundleOf(...encounters);
    return bundleOf();
  };

  if (opts.patientFetchHandler) {
    const handler = opts.patientFetchHandler;
    const delay = opts.fetchDelayMs ?? 0;
    fhir.fetchSummaryBundle = async (pid, token) => {
      fhir.calls.push({ method: 'fetchSummaryBundle', args: [pid, token] });
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      return handler(String(pid), token);
    };
  } else if (opts.fetchDelayMs && opts.fetchDelayMs > 0) {
    const original = fhir.fetchSummaryBundle.bind(fhir);
    const delay = opts.fetchDelayMs;
    fhir.fetchSummaryBundle = async (pid, token) => {
      await new Promise((r) => setTimeout(r, delay));
      return original(pid, token);
    };
  }

  const worker = new DefaultPrewarmWorker({
    fhir,
    tokens,
    bundleCache,
    summaryCache,
    orchestrator,
    tracer,
    site: SITE,
    projector: projectBundle,
    now: () => FROZEN_NOW,
  });

  return { redis, bundleCache, summaryCache, fhir, tokens, orchestrator, worker };
}

// ---------------------------------------------------------------------------
// Scenario implementations
// ---------------------------------------------------------------------------

async function runPanelScan(c: BaseCase): Promise<void> {
  const w = wire({ appointments: c.appointments ?? [], encounters: c.encounters ?? [] });
  try {
    const result = await w.worker.tick();
    expect(result.candidatesFound === 0, `expected 0 candidates, got ${result.candidatesFound}`);
    const searches = w.fhir.calls.filter((c) => c.method === 'search');
    const expected = c.expectedSearchCalls ?? 2;
    expect(searches.length === expected, `expected ${expected} search calls, got ${searches.length}`);
    if (c.expectedAppointmentParams) {
      const apptCall = searches.find((s) => s.args[0] === 'Appointment');
      expect(apptCall !== undefined, 'no Appointment search issued');
      expect(
        JSON.stringify(apptCall?.args[1]) === JSON.stringify(c.expectedAppointmentParams),
        `Appointment params mismatch: ${JSON.stringify(apptCall?.args[1])}`,
      );
    } else {
      // Default: assert against the canonical params builder.
      const apptCall = searches.find((s) => s.args[0] === 'Appointment');
      expect(
        JSON.stringify(apptCall?.args[1]) === JSON.stringify(appointmentSearchParams(FROZEN_NOW)),
        `Appointment params mismatch: ${JSON.stringify(apptCall?.args[1])}`,
      );
    }
    if (c.expectedEncounterParams) {
      const encCall = searches.find((s) => s.args[0] === 'Encounter');
      expect(encCall !== undefined, 'no Encounter search issued');
      expect(
        JSON.stringify(encCall?.args[1]) === JSON.stringify(c.expectedEncounterParams),
        `Encounter params mismatch: ${JSON.stringify(encCall?.args[1])}`,
      );
    } else {
      const encCall = searches.find((s) => s.args[0] === 'Encounter');
      expect(
        JSON.stringify(encCall?.args[1]) === JSON.stringify(encounterSearchParams()),
        `Encounter params mismatch: ${JSON.stringify(encCall?.args[1])}`,
      );
    }
  } finally {
    await w.redis.quit();
  }
}

async function runBatching(c: BaseCase): Promise<void> {
  const count = c.appointmentCount ?? 10;
  const apps = Array.from({ length: count }, (_, i) =>
    makeAppointmentResource(`appt-${i}`, `patient-batch-${i}`),
  );
  const w = wire({
    appointments: apps,
    patientFetchHandler: async (pid) =>
      bundleOf({ resourceType: 'Patient', id: pid, name: [{ family: 'T', given: ['T'] }] }),
  });
  try {
    const first = await w.worker.tick();
    const expectedFirst = c.expectedFirstTickWarmed ?? 5;
    expect(
      first.bundlesWarmed + first.briefingsWarmed === expectedFirst,
      `first tick warmed ${first.bundlesWarmed + first.briefingsWarmed}, expected ${expectedFirst}`,
    );
    expect(
      first.candidatesFound === count * 2,
      `expected ${count * 2} candidates, got ${first.candidatesFound}`,
    );
    const second = await w.worker.tick();
    const minSecond = c.expectedSecondTickAtLeast ?? 5;
    expect(
      second.bundlesWarmed + second.briefingsWarmed >= minSecond,
      `second tick warmed ${second.bundlesWarmed + second.briefingsWarmed}, expected >= ${minSecond}`,
    );
  } finally {
    await w.redis.quit();
  }
}

async function runBatchingConcurrency(c: BaseCase): Promise<void> {
  const count = c.appointmentCount ?? 7;
  const apps = Array.from({ length: count }, (_, i) =>
    makeAppointmentResource(`appt-${i}`, `patient-conc-${i}`),
  );
  let inFlight = 0;
  let observedMax = 0;
  const w = wire({
    appointments: apps,
    patientFetchHandler: async (pid) => {
      inFlight += 1;
      observedMax = Math.max(observedMax, inFlight);
      await new Promise((r) => setTimeout(r, 10));
      inFlight -= 1;
      return bundleOf({
        resourceType: 'Patient',
        id: pid,
        name: [{ family: 'T', given: ['T'] }],
      });
    },
  });
  try {
    await w.worker.tick();
    const expectedMax = c.expectedMaxInFlight ?? 5;
    expect(
      observedMax <= expectedMax,
      `concurrent fetches exceeded cap: observed ${observedMax}, expected <= ${expectedMax}`,
    );
  } finally {
    await w.redis.quit();
  }
}

async function runAlreadyCached(c: BaseCase): Promise<void> {
  const apptIdValue = c.appointmentId ?? 'appt-cached';
  const pidValue = c.patientId ?? 'patient-elena-rivera';
  const w = wire({
    appointments: [makeAppointmentResource(apptIdValue, pidValue)],
  });
  try {
    // Pre-cache the bundle so the bundle warm path is skipped.
    await w.bundleCache.set(
      SITE,
      patientId(pidValue),
      projectBundle(
        bundleOf({
          resourceType: 'Patient',
          id: pidValue,
          name: [{ family: 'X', given: ['Y'] }],
        }),
        SITE,
      ),
      600,
    );
    w.fhir.calls.length = 0;
    const result = await w.worker.tick();
    expect(
      result.bundlesWarmed === 0,
      `expected 0 bundle warms (already cached), got ${result.bundlesWarmed}`,
    );
    const fetched = w.fhir.calls.filter((c) => c.method === 'fetchSummaryBundle');
    expect(fetched.length === 0, `expected 0 fetchSummaryBundle calls, got ${fetched.length}`);
    // Briefing is independent of bundle cache state (Layer 2 separately keyed).
    expect(result.briefingsWarmed === 1, `expected 1 briefing warm, got ${result.briefingsWarmed}`);
  } finally {
    await w.redis.quit();
  }
}

async function runWarmBundle(c: BaseCase): Promise<void> {
  const apptIdValue = c.appointmentId ?? 'appt-warm-bundle';
  const pidValue = c.patientId ?? 'patient-elena-rivera';
  const w = wire({
    appointments: [makeAppointmentResource(apptIdValue, pidValue)],
  });
  try {
    const result = await w.worker.tick();
    expect(result.bundlesWarmed === 1, `expected 1 bundle warm, got ${result.bundlesWarmed}`);
    const fetched = w.fhir.calls.filter((c) => c.method === 'fetchSummaryBundle');
    expect(fetched.length === 1, `expected exactly 1 fetchSummaryBundle, got ${fetched.length}`);
    const expectedToken = c.expectedSystemToken ?? 'mock-system-token';
    expect(
      fetched[0]?.args[1] === expectedToken,
      `expected system token "${expectedToken}", got "${String(fetched[0]?.args[1])}"`,
    );
    const cached = await w.bundleCache.get(SITE, patientId(pidValue));
    expect(cached !== null, 'bundle did not land in BundleCache');
  } finally {
    await w.redis.quit();
  }
}

async function runWarmBriefing(c: BaseCase): Promise<void> {
  const apptIdValue = c.appointmentId ?? 'appt-warm-briefing';
  const pidValue = c.patientId ?? 'patient-elena-rivera';
  const practitioner = c.practitionerId ?? 'prac-anand';
  const w = wire({
    appointments: [makeAppointmentResource(apptIdValue, pidValue, 'booked', practitioner)],
  });
  try {
    const result = await w.worker.tick();
    expect(result.briefingsWarmed === 1, `expected 1 briefing warm, got ${result.briefingsWarmed}`);
    expect(
      w.orchestrator.briefingCalls.length === 1,
      `expected 1 Orchestrator.briefing call, got ${w.orchestrator.briefingCalls.length}`,
    );
    const briefingCall = w.orchestrator.briefingCalls[0];
    expect(briefingCall?.patientId === pidValue, `briefing patientId mismatch: ${String(briefingCall?.patientId)}`);
    expect(briefingCall?.appointmentId === apptIdValue, `briefing apptId mismatch: ${String(briefingCall?.appointmentId)}`);
    const stored = await w.summaryCache.get(
      SITE,
      userId(practitioner),
      patientId(pidValue),
      appointmentId(apptIdValue),
    );
    expect(stored !== null, 'briefing not stored in SummaryCache');
  } finally {
    await w.redis.quit();
  }
}

async function runEvictionStatus(c: BaseCase): Promise<void> {
  const status = c.status ?? 'fulfilled';
  const apptIdValue = c.appointmentId ?? 'appt-evict';
  const pidValue = c.patientId ?? 'patient-elena-rivera';
  const practitioner = c.practitionerId ?? 'prac-anand';
  const w = wire({
    appointments: [makeAppointmentResource(apptIdValue, pidValue, status, practitioner)],
  });
  try {
    await w.summaryCache.set(
      SITE,
      userId(practitioner),
      patientId(pidValue),
      appointmentId(apptIdValue),
      'stale briefing',
      3600,
    );
    await w.worker.tick();
    const after = await w.summaryCache.get(
      SITE,
      userId(practitioner),
      patientId(pidValue),
      appointmentId(apptIdValue),
    );
    expect(after === null, `expected ${status} appointment to evict L2 entry, still present`);
  } finally {
    await w.redis.quit();
  }
}

async function runIdempotency(c: BaseCase): Promise<void> {
  const apptIdValue = c.appointmentId ?? 'appt-idempotent';
  const pidValue = c.patientId ?? 'patient-elena-rivera';
  const w = wire({
    appointments: [makeAppointmentResource(apptIdValue, pidValue)],
  });
  try {
    await w.worker.tick();
    await w.worker.tick();
    const fetched = w.fhir.calls.filter((c) => c.method === 'fetchSummaryBundle');
    expect(
      fetched.length === 1,
      `expected exactly 1 underlying fetchSummaryBundle across two ticks, got ${fetched.length}`,
    );
  } finally {
    await w.redis.quit();
  }
}

const SCENARIOS: Record<string, (c: BaseCase) => Promise<void>> = {
  'panel-scan': runPanelScan,
  batching: runBatching,
  'batching-concurrency': runBatchingConcurrency,
  'already-cached': runAlreadyCached,
  'warm-bundle': runWarmBundle,
  'warm-briefing': runWarmBriefing,
  'eviction-status': runEvictionStatus,
  idempotency: runIdempotency,
};

async function runOne(c: BaseCase): Promise<CaseResult> {
  const fn = SCENARIOS[c.scenario];
  const started = Date.now();
  if (!fn) {
    return {
      id: c.id,
      scenario: c.scenario,
      pass: false,
      durationMs: Date.now() - started,
      detail: `Unknown scenario: ${c.scenario}`,
    };
  }
  try {
    await fn(c);
    return { id: c.id, scenario: c.scenario, pass: true, durationMs: Date.now() - started };
  } catch (err) {
    return {
      id: c.id,
      scenario: c.scenario,
      pass: false,
      durationMs: Date.now() - started,
      detail: err instanceof Error ? (err.stack ?? err.message) : String(err),
    };
  }
}

function summarize(results: CaseResult[]): { total: number; passed: number; failed: number } {
  return results.reduce(
    (acc, r) => ({
      total: acc.total + 1,
      passed: acc.passed + (r.pass ? 1 : 0),
      failed: acc.failed + (r.pass ? 0 : 1),
    }),
    { total: 0, passed: 0, failed: 0 },
  );
}

function report(results: CaseResult[]): void {
  process.stdout.write('\n=== eval:prewarm report ===\n');
  for (const r of results) {
    const tag = r.pass ? 'PASS' : 'FAIL';
    process.stdout.write(`  [${tag}] ${r.id} (${r.scenario}, ${r.durationMs}ms)\n`);
    if (!r.pass && r.detail) {
      const indented = r.detail.split('\n').map((l) => `         ${l}`).join('\n');
      process.stdout.write(`${indented}\n`);
    }
  }
  const summary = summarize(results);
  process.stdout.write(
    `\nTotal: ${summary.total}  Passed: ${summary.passed}  Failed: ${summary.failed}\n`,
  );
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
  process.stderr.write(
    `eval:prewarm crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
