/**
 * Unit tests for DefaultPrewarmWorker.tick():
 *  - panel-scan happy path → bundle warm + briefing warm
 *  - already-cached candidates filtered out
 *  - per-candidate errors counted but don't abort the tick
 *  - eviction on terminal appointment status (fulfilled/noshow)
 *  - idempotency: second tick against same candidates re-uses S4
 *    single-flight (one underlying FHIR fetch)
 *  - start()/stop() schedule + cancel via injectable scheduler
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DefaultPrewarmWorker,
  buildPrewarmWorker,
  type PrewarmScheduler,
} from '../../../src/prewarm/index.ts';
import { RedisBundleCache } from '../../../src/cache/bundle-cache.ts';
import { createInMemoryRedisClient } from '../../../src/cache/redis-client.ts';
import { projectBundle } from '../../../src/fixtures/mocks/mock-patient-context-loader.ts';
import { MockFhirClient } from '../../../src/fixtures/mocks/mock-fhir-client.ts';
import { MockOrchestrator } from '../../../src/fixtures/mocks/mock-orchestrator.ts';
import { MockSummaryCache } from '../../../src/fixtures/mocks/mock-summary-cache.ts';
import { MockTokenSource } from '../../../src/fixtures/mocks/mock-token-source.ts';
import { MockTracer, NoOpTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';
import {
  appointmentId,
  patientId,
  siteId,
  userId,
} from '../../../src/types/ids.ts';
import type { RawBundle } from '../../../src/types/fhir.ts';

const FROZEN_NOW = new Date('2026-04-30T10:00:00.000Z');
const SITE = siteId('site-default');

function bundleOf(...resources: unknown[]): RawBundle {
  return {
    resourceType: 'Bundle',
    type: 'searchset',
    total: resources.length,
    entry: resources.map((r) => ({ resource: r })),
  };
}

function makeAppointmentResource(
  apptId: string,
  patientFixtureId: string,
  status: string = 'booked',
  practitionerSuffix: string = 'prac-anand',
  startMs: number = FROZEN_NOW.getTime() + 5 * 60 * 1000,
): unknown {
  return {
    resourceType: 'Appointment',
    id: apptId,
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
  scheduler?: PrewarmScheduler;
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

  // Override search to feed canned panel data; preserve fetchSummaryBundle
  // for the warm path (returns the fixture bundle).
  fhir.search = async (resourceType) => {
    fhir.calls.push({ method: 'search', args: [resourceType, {}, 'sys'] });
    if (resourceType === 'Appointment') return bundleOf(...appointments);
    if (resourceType === 'Encounter') return bundleOf(...encounters);
    return bundleOf();
  };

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
    ...(opts.scheduler !== undefined ? { scheduler: opts.scheduler } : {}),
  });

  return { redis, bundleCache, summaryCache, fhir, tokens, orchestrator, worker };
}

test('tick() warms a bundle and a briefing for one upcoming appointment', async () => {
  const w = wire({
    appointments: [makeAppointmentResource('appt-1', 'patient-elena-rivera')],
  });
  try {
    const result = await w.worker.tick();
    assert.equal(result.candidatesFound, 2, '1 bundle + 1 briefing candidate');
    assert.equal(result.bundlesWarmed, 1);
    assert.equal(result.briefingsWarmed, 1);
    assert.equal(result.errors, 0);

    const fetched = w.fhir.calls.filter((c) => c.method === 'fetchSummaryBundle');
    assert.equal(fetched.length, 1, 'one underlying FHIR fetch');
    assert.equal(fetched[0]?.args[1], 'mock-system-token', 'system token used');

    assert.equal(w.orchestrator.briefingCalls.length, 1, 'briefing called once');
    const briefingCall = w.orchestrator.briefingCalls[0];
    assert.equal(briefingCall?.patientId, 'patient-elena-rivera');
    assert.equal(briefingCall?.appointmentId, 'appt-1');

    const cached = await w.bundleCache.get(SITE, patientId('patient-elena-rivera'));
    assert.ok(cached, 'bundle landed in cache');

    const briefing = await w.summaryCache.get(
      SITE,
      userId('prac-anand'),
      patientId('patient-elena-rivera'),
      appointmentId('appt-1'),
    );
    assert.equal(briefing !== null, true, 'briefing landed in summary cache');
  } finally {
    await w.redis.quit();
  }
});

test('tick() batches 10 candidates into 1 batch of 5 + 5 deferred', async () => {
  const appointments = Array.from({ length: 10 }, (_, i) =>
    makeAppointmentResource(`appt-${i}`, `patient-batch-${i}`),
  );
  const w = wire({ appointments });
  try {
    // Stub fetchSummaryBundle so unknown patient ids don't 404.
    w.fhir.fetchSummaryBundle = async (pid, token) => {
      w.fhir.calls.push({ method: 'fetchSummaryBundle', args: [pid, token] });
      return bundleOf({
        resourceType: 'Patient',
        id: pid,
        name: [{ family: 'Test', given: ['T'] }],
      });
    };
    const result = await w.worker.tick();
    // 10 bundle + 10 briefing = 20 candidates total; only first 5 processed.
    assert.equal(result.candidatesFound, 20);
    assert.equal(result.bundlesWarmed + result.briefingsWarmed, 5);
  } finally {
    await w.redis.quit();
  }
});

test('tick() skips candidates already cached in Layer 1', async () => {
  const w = wire({
    appointments: [makeAppointmentResource('appt-1', 'patient-elena-rivera')],
  });
  try {
    // Pre-warm the cache.
    await w.bundleCache.set(
      SITE,
      patientId('patient-elena-rivera'),
      projectBundle(
        bundleOf({
          resourceType: 'Patient',
          id: 'patient-elena-rivera',
          name: [{ family: 'R', given: ['E'] }],
        }),
        SITE,
      ),
      600,
    );
    w.fhir.calls.length = 0;

    const result = await w.worker.tick();
    // Bundle pre-cached → not a candidate. Briefing still warmed.
    assert.equal(result.bundlesWarmed, 0);
    assert.equal(result.briefingsWarmed, 1);
    const fetched = w.fhir.calls.filter((c) => c.method === 'fetchSummaryBundle');
    assert.equal(fetched.length, 0, 'no FHIR fetchSummaryBundle on already-cached');
  } finally {
    await w.redis.quit();
  }
});

test('tick() per-candidate error is counted, does not abort the tick', async () => {
  const w = wire({
    appointments: [
      makeAppointmentResource('appt-good', 'patient-elena-rivera'),
      makeAppointmentResource('appt-bad', 'patient-error'),
    ],
  });
  try {
    const original = w.fhir.fetchSummaryBundle.bind(w.fhir);
    w.fhir.fetchSummaryBundle = async (pid, token) => {
      if (String(pid) === 'patient-error') throw new Error('upstream-down');
      return original(pid, token);
    };
    const result = await w.worker.tick();
    assert.ok(result.errors >= 1, 'at least one error counted');
    assert.ok(result.bundlesWarmed >= 1, 'good candidate still warmed');
  } finally {
    await w.redis.quit();
  }
});

test('tick() evicts Layer-2 entries on terminal appointment status (fulfilled)', async () => {
  const APPT = appointmentId('appt-fulfilled');
  const w = wire({
    appointments: [
      makeAppointmentResource('appt-fulfilled', 'patient-elena-rivera', 'fulfilled'),
    ],
  });
  try {
    // Pre-seed a Layer-2 entry — simulating a briefing rendered before the
    // appointment was checked out.
    await w.summaryCache.set(
      SITE,
      userId('prac-anand'),
      patientId('patient-elena-rivera'),
      APPT,
      'stale briefing',
      3600,
    );
    await w.worker.tick();
    const after = await w.summaryCache.get(
      SITE,
      userId('prac-anand'),
      patientId('patient-elena-rivera'),
      APPT,
    );
    assert.equal(after, null, 'fulfilled appointment evicted L2 entry');
  } finally {
    await w.redis.quit();
  }
});

test('tick() evicts Layer-2 entries on terminal appointment status (noshow)', async () => {
  const APPT = appointmentId('appt-noshow');
  const w = wire({
    appointments: [
      makeAppointmentResource('appt-noshow', 'patient-elena-rivera', 'noshow'),
    ],
  });
  try {
    await w.summaryCache.set(
      SITE,
      userId('prac-anand'),
      patientId('patient-elena-rivera'),
      APPT,
      'stale briefing',
      3600,
    );
    await w.worker.tick();
    const after = await w.summaryCache.get(
      SITE,
      userId('prac-anand'),
      patientId('patient-elena-rivera'),
      APPT,
    );
    assert.equal(after, null, 'noshow appointment evicted L2 entry');
  } finally {
    await w.redis.quit();
  }
});

test('two ticks against the same candidate set issue exactly one underlying FHIR fetch', async () => {
  const w = wire({
    appointments: [makeAppointmentResource('appt-1', 'patient-elena-rivera')],
  });
  try {
    await w.worker.tick();
    await w.worker.tick();
    const fetches = w.fhir.calls.filter((c) => c.method === 'fetchSummaryBundle');
    assert.equal(fetches.length, 1, 'second tick re-used Layer 1 (single-flight via S4)');
  } finally {
    await w.redis.quit();
  }
});

test('overlapping tick() calls collapse onto the same in-flight promise', async () => {
  const w = wire({
    appointments: [makeAppointmentResource('appt-1', 'patient-elena-rivera')],
  });
  try {
    const original = w.fhir.fetchSummaryBundle.bind(w.fhir);
    w.fhir.fetchSummaryBundle = async (pid, token) => {
      await new Promise((r) => setTimeout(r, 20));
      return original(pid, token);
    };
    const [a, b] = await Promise.all([w.worker.tick(), w.worker.tick()]);
    assert.deepEqual(a, b, 'both callers received the same TickResult');
    const fetches = w.fhir.calls.filter((c) => c.method === 'fetchSummaryBundle');
    assert.equal(fetches.length, 1);
  } finally {
    await w.redis.quit();
  }
});

test('start() schedules a tick at the configured interval; stop() clears it', async () => {
  let scheduledMs: number | null = null;
  let cleared = false;
  const handle = Symbol('handle');
  const scheduler: PrewarmScheduler = {
    setInterval(_handler, ms): unknown {
      scheduledMs = ms;
      return handle;
    },
    clearInterval(h): void {
      if (h === handle) cleared = true;
    },
  };
  const w = wire({ scheduler });
  try {
    await w.worker.start();
    assert.equal(scheduledMs, 60 * 1000);
    await w.worker.stop();
    assert.equal(cleared, true);
  } finally {
    await w.redis.quit();
  }
});

test('tick() with NO candidates and NO evictions does NOT create a Langfuse trace', async () => {
  // Empty panel — no appointments, no encounters. Pre-flight finds zero
  // work; tick() should skip the tracer.trace('prewarm.tick', ...) call so
  // the dashboard isn't flooded with empty ticks. Verified by using a
  // MockTracer (which records every trace as a span entry) and asserting
  // no 'prewarm.tick' span was created.
  const fhir = new MockFhirClient();
  const tokens = new MockTokenSource();
  const summaryCache = new MockSummaryCache();
  const redis = createInMemoryRedisClient();
  const tracer = new MockTracer();
  try {
    const bundleCache = new RedisBundleCache(redis);
    const orchestrator = new MockOrchestrator();
    fhir.search = async () => bundleOf();
    const worker = new DefaultPrewarmWorker({
      fhir, tokens, bundleCache, summaryCache, orchestrator, tracer,
      site: SITE, projector: projectBundle, now: () => FROZEN_NOW,
    });

    const result = await worker.tick();

    assert.equal(result.candidatesFound, 0);
    assert.equal(result.bundlesWarmed, 0);
    assert.equal(result.briefingsWarmed, 0);
    assert.equal(result.errors, 0);

    const traceSpan = tracer.spans.find((s) => s.name === 'prewarm.tick');
    assert.equal(traceSpan, undefined,
      'idle tick must NOT create a prewarm.tick trace; got: ' +
      JSON.stringify(tracer.spans.map((s) => s.name)));
  } finally {
    await redis.quit();
  }
});

test('tick() with at least one cache miss DOES create a Langfuse trace', async () => {
  // One upcoming appointment for an uncached patient → real work →
  // trace must be emitted so the warming activity shows up in the dash.
  const fhir = new MockFhirClient();
  const tokens = new MockTokenSource();
  const summaryCache = new MockSummaryCache();
  const redis = createInMemoryRedisClient();
  const tracer = new MockTracer();
  try {
    const bundleCache = new RedisBundleCache(redis);
    const orchestrator = new MockOrchestrator();
    fhir.search = async (resourceType) => {
      if (resourceType === 'Appointment') {
        return bundleOf(makeAppointmentResource('appt-1', 'patient-elena-rivera'));
      }
      return bundleOf();
    };
    const worker = new DefaultPrewarmWorker({
      fhir, tokens, bundleCache, summaryCache, orchestrator, tracer,
      site: SITE, projector: projectBundle, now: () => FROZEN_NOW,
    });

    const result = await worker.tick();

    assert.ok(result.candidatesFound > 0, 'expected real work');
    const traceSpan = tracer.spans.find((s) => s.name === 'prewarm.tick');
    assert.ok(traceSpan, 'work-bearing tick must emit a prewarm.tick trace');
  } finally {
    await redis.quit();
  }
});

test('tick() with everything already cached does NOT trace (idempotent re-tick)', async () => {
  // First tick warms; second tick against the same panel finds everything
  // already cached → no work → no second trace.
  const fhir = new MockFhirClient();
  const tokens = new MockTokenSource();
  const summaryCache = new MockSummaryCache();
  const redis = createInMemoryRedisClient();
  const tracer = new MockTracer();
  try {
    const bundleCache = new RedisBundleCache(redis);
    const orchestrator = new MockOrchestrator();
    fhir.search = async (resourceType) => {
      if (resourceType === 'Appointment') {
        return bundleOf(makeAppointmentResource('appt-1', 'patient-elena-rivera'));
      }
      return bundleOf();
    };
    const worker = new DefaultPrewarmWorker({
      fhir, tokens, bundleCache, summaryCache, orchestrator, tracer,
      site: SITE, projector: projectBundle, now: () => FROZEN_NOW,
    });

    await worker.tick();
    const tracesAfterFirst = tracer.spans.filter((s) => s.name === 'prewarm.tick').length;
    assert.equal(tracesAfterFirst, 1, 'first tick warms → one trace');

    tracer.reset();

    await worker.tick();
    const tracesAfterSecond = tracer.spans.filter((s) => s.name === 'prewarm.tick').length;
    assert.equal(tracesAfterSecond, 0,
      'second tick is fully cached → no trace emitted (signal-not-noise)');
  } finally {
    await redis.quit();
  }
});

test('buildPrewarmWorker constructs an instance implementing PrewarmWorker', async () => {
  const fhir = new MockFhirClient();
  const tokens = new MockTokenSource();
  const summaryCache = new MockSummaryCache();
  const redis = createInMemoryRedisClient();
  try {
    const bundleCache = new RedisBundleCache(redis);
    const orchestrator = new MockOrchestrator();
    const tracer = new NoOpTracer();
    fhir.search = async () => bundleOf();
    const worker = buildPrewarmWorker({
      fhir,
      tokens,
      bundleCache,
      summaryCache,
      orchestrator,
      tracer,
      site: SITE,
      projector: projectBundle,
    });
    const result = await worker.tick();
    assert.equal(result.candidatesFound, 0);
    assert.equal(result.bundlesWarmed, 0);
  } finally {
    await redis.quit();
  }
});
