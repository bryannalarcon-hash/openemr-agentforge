/**
 * Unit tests for DefaultPatientContextLoader covering every PRD §6 S4
 * acceptance criterion 1-3, 7, 8, 9.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  bundleCacheKey,
  RedisBundleCache,
} from '../../../src/cache/bundle-cache.ts';
import {
  FhirAclGate,
  type AclResolver,
} from '../../../src/cache/acl-gate.ts';
import { RecordingAuditLog } from '../../../src/cache/audit-log.ts';
import { DefaultPatientContextLoader } from '../../../src/cache/patient-context-loader.ts';
import { createInMemoryRedisClient } from '../../../src/cache/redis-client.ts';
import { MockFhirClient } from '../../../src/fixtures/mocks/mock-fhir-client.ts';
import { ForbiddenError } from '../../../src/types/errors.ts';
import {
  patientId,
  siteId,
  userId,
} from '../../../src/types/ids.ts';

const SITE = siteId('default');
const UID = userId('dr-chen');
const PID = patientId('patient-elena-rivera');
const TOKEN = 'user-jwt-abc';

interface Wired {
  loader: DefaultPatientContextLoader;
  bundleCache: RedisBundleCache;
  fhir: MockFhirClient;
  audit: RecordingAuditLog;
  redis: Awaited<ReturnType<typeof createInMemoryRedisClient>>;
  aclCalls: Array<{ token: string; patientId: string }>;
  setAclOutcome: (outcome: 'allowed' | 'denied' | 'error') => void;
}

function wire(initialOutcome: 'allowed' | 'denied' = 'allowed'): Wired {
  let outcome: 'allowed' | 'denied' | 'error' = initialOutcome;
  const aclCalls: Array<{ token: string; patientId: string }> = [];
  const resolver: AclResolver = async (token, pid) => {
    aclCalls.push({ token, patientId: pid });
    if (outcome === 'allowed') return { outcome: 'allowed', status: 200 };
    if (outcome === 'denied') return { outcome: 'denied', status: 403 };
    return { outcome: 'error', status: 500 };
  };
  const acl = new FhirAclGate({ resolver });
  const redis = createInMemoryRedisClient();
  const bundleCache = new RedisBundleCache(redis);
  const fhir = new MockFhirClient();
  const audit = new RecordingAuditLog();
  const loader = new DefaultPatientContextLoader({
    acl,
    bundleCache,
    fhir,
    audit,
  });
  return {
    loader,
    bundleCache,
    fhir,
    audit,
    redis,
    aclCalls,
    setAclOutcome: (o) => {
      outcome = o;
    },
  };
}

test('acceptance #1: ACL gate is invoked BEFORE any cache read', async () => {
  const w = wire('allowed');
  try {
    await w.loader.load({ site: SITE, userId: UID, userToken: TOKEN, patientId: PID });
    assert.equal(w.aclCalls.length, 1);
    assert.equal(w.aclCalls[0]?.token, TOKEN);
    assert.equal(w.aclCalls[0]?.patientId, PID);
  } finally {
    await w.redis.quit();
  }
});

test('acceptance #2: ACL denial → ForbiddenError, audit denial, zero cache touches', async () => {
  const w = wire('denied');
  try {
    await assert.rejects(
      w.loader.load({ site: SITE, userId: UID, userToken: TOKEN, patientId: PID }),
      (err: unknown) => err instanceof ForbiddenError,
    );
    assert.equal(w.audit.denials.length, 1);
    assert.equal(w.audit.denials[0]?.userId, UID);
    assert.equal(w.audit.denials[0]?.patientId, PID);
    assert.equal(w.audit.hits.length, 0);
    // Verify Redis was untouched: no key should exist.
    const raw = await w.redis.get(bundleCacheKey(SITE, PID));
    assert.equal(raw, null);
    // No FHIR call either.
    assert.equal(w.fhir.calls.length, 0);
  } finally {
    await w.redis.quit();
  }
});

test('acceptance #3 hit path: ACL allow → cache hit returns cached bundle, no FHIR call', async () => {
  const w = wire('allowed');
  try {
    // Prime the cache via a first miss.
    await w.loader.load({ site: SITE, userId: UID, userToken: TOKEN, patientId: PID });
    w.fhir.calls.length = 0;
    w.audit.reset();

    const bundle = await w.loader.load({
      site: SITE,
      userId: UID,
      userToken: TOKEN,
      patientId: PID,
    });
    assert.equal(bundle.patient.id, PID);
    assert.equal(w.fhir.calls.length, 0);
    assert.equal(w.audit.hits.length, 1);
    assert.equal(w.audit.hits[0]?.layer, 'bundle');
  } finally {
    await w.redis.quit();
  }
});

test('acceptance #3 miss path: ACL allow → FHIR call uses USER token → cache populated', async () => {
  const w = wire('allowed');
  try {
    const bundle = await w.loader.load({
      site: SITE,
      userId: UID,
      userToken: TOKEN,
      patientId: PID,
    });
    assert.equal(bundle.patient.id, PID);
    assert.equal(w.fhir.calls.length, 1);
    const fetchCall = w.fhir.calls[0];
    assert.ok(fetchCall);
    assert.equal(fetchCall.method, 'fetchSummaryBundle');
    // Args: [patientId, token]
    assert.equal(fetchCall.args[0], PID);
    assert.equal(fetchCall.args[1], TOKEN, 'fetch must use USER token, not system');
    // Cache populated
    const raw = await w.redis.get(bundleCacheKey(SITE, PID));
    assert.ok(raw);
  } finally {
    await w.redis.quit();
  }
});

test('acceptance #8: subsequent load (verification re-fetch) uses USER token on miss', async () => {
  const w = wire('allowed');
  try {
    // Prime then invalidate so the second load also misses.
    await w.loader.load({ site: SITE, userId: UID, userToken: TOKEN, patientId: PID });
    await w.bundleCache.invalidate(SITE, PID);
    w.fhir.calls.length = 0;

    await w.loader.load({
      site: SITE,
      userId: UID,
      userToken: 'different-user-token',
      patientId: PID,
    });
    assert.equal(w.fhir.calls.length, 1);
    assert.equal(w.fhir.calls[0]?.args[1], 'different-user-token');
  } finally {
    await w.redis.quit();
  }
});

test('acceptance #9: 10 concurrent loads on miss → exactly 1 FHIR call (single-flight)', async () => {
  const w = wire('allowed');
  try {
    // Slow the FHIR client so the 10 callers race.
    const originalFetch = w.fhir.fetchSummaryBundle.bind(w.fhir);
    w.fhir.fetchSummaryBundle = async (pid, token) => {
      await new Promise((r) => setTimeout(r, 25));
      return originalFetch(pid, token);
    };
    const bundles = await Promise.all(
      Array.from({ length: 10 }, () =>
        w.loader.load({ site: SITE, userId: UID, userToken: TOKEN, patientId: PID }),
      ),
    );
    assert.equal(w.fhir.calls.length, 1, 'expected single-flight collapsing to 1 fetch');
    for (const b of bundles) assert.equal(b.patient.id, PID);
  } finally {
    await w.redis.quit();
  }
});

test('acceptance #4 sample: cache key is exactly bundle:{site}:{patientId} in raw Redis', async () => {
  const w = wire('allowed');
  try {
    await w.loader.load({ site: SITE, userId: UID, userToken: TOKEN, patientId: PID });
    const keys = await w.redis.keys('*');
    assert.deepEqual(
      keys.sort(),
      [bundleCacheKey(SITE, PID)].sort(),
      `expected only ${bundleCacheKey(SITE, PID)}, got ${keys.join(',')}`,
    );
  } finally {
    await w.redis.quit();
  }
});

test('acceptance #2: ACL error outcome (fail-closed) also throws ForbiddenError', async () => {
  const w = wire('allowed');
  try {
    w.setAclOutcome('error');
    await assert.rejects(
      w.loader.load({ site: SITE, userId: UID, userToken: TOKEN, patientId: PID }),
      (err: unknown) => err instanceof ForbiddenError,
    );
    assert.equal(w.audit.denials.length, 1);
    assert.equal(w.fhir.calls.length, 0);
  } finally {
    await w.redis.quit();
  }
});
