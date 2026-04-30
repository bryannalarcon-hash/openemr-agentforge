/**
 * S4 Cache Layer eval runner — `npm run eval:cache` entry point.
 *
 * Loads every JSON case under `tests/eval/cache/cases/`, dispatches by
 * `scenario`, and asserts on the PRD §6 S4 acceptance criteria. Every
 * case runs against an isolated `ioredis-mock` instance + `MockFhirClient`
 * so the eval is fully hermetic (no real Redis, no network).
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

import { bundleCacheKey, RedisBundleCache } from '../../../src/cache/bundle-cache.ts';
import {
  conversationKey,
  RedisConversationStore,
  type RedisConversationStoreOptions,
} from '../../../src/cache/conversation-store.ts';
import {
  FhirAclGate,
  type AclResolver,
} from '../../../src/cache/acl-gate.ts';
import { RecordingAuditLog } from '../../../src/cache/audit-log.ts';
import { DefaultPatientContextLoader } from '../../../src/cache/patient-context-loader.ts';
import { createInMemoryRedisClient } from '../../../src/cache/redis-client.ts';
import {
  RedisSummaryCache,
  summaryCacheKey,
} from '../../../src/cache/summary-cache.ts';
import type { ConversationState } from '../../../src/types/conversation.ts';
import { ForbiddenError } from '../../../src/types/errors.ts';
import {
  appointmentId,
  conversationId,
  patientId,
  siteId,
  userId,
  type AppointmentId,
  type ConversationId,
  type PatientId,
  type SiteId,
  type UserId,
} from '../../../src/types/ids.ts';
import { MockFhirClient } from '../../../src/fixtures/mocks/mock-fhir-client.ts';

interface BaseCase {
  id: string;
  description: string;
  scenario: string;
  patientId?: string;
  userId?: string;
  site?: string;
  appointmentId?: string;
  conversationId?: string;
  ttlSeconds?: number;
  slidingWindowSeconds?: number;
  concurrency?: number;
  fetchDelayMs?: number;
  expectedKey?: string;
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

interface Wired {
  redis: ReturnType<typeof createInMemoryRedisClient>;
  bundleCache: RedisBundleCache;
  summaryCache: RedisSummaryCache;
  conversationStore: RedisConversationStore;
  loader: DefaultPatientContextLoader;
  fhir: MockFhirClient;
  audit: RecordingAuditLog;
}

function wire(opts: { allow: boolean; conversationOptions?: RedisConversationStoreOptions }): Wired {
  const resolver: AclResolver = async () =>
    opts.allow
      ? { outcome: 'allowed', status: 200 }
      : { outcome: 'denied', status: 403 };
  const acl = new FhirAclGate({ resolver });
  const redis = createInMemoryRedisClient();
  const bundleCache = new RedisBundleCache(redis);
  const summaryCache = new RedisSummaryCache(redis);
  const conversationStore = new RedisConversationStore(redis, opts.conversationOptions ?? {});
  const fhir = new MockFhirClient();
  const audit = new RecordingAuditLog();
  const loader = new DefaultPatientContextLoader({ acl, bundleCache, fhir, audit });
  return { redis, bundleCache, summaryCache, conversationStore, loader, fhir, audit };
}

function expect(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function ids(c: BaseCase): {
  pid: PatientId;
  uid: UserId;
  site: SiteId;
  appt: AppointmentId;
  cid: ConversationId;
} {
  return {
    pid: patientId(c.patientId ?? 'patient-elena-rivera'),
    uid: userId(c.userId ?? 'dr-chen'),
    site: siteId(c.site ?? 'site-default'),
    appt: appointmentId(c.appointmentId ?? 'appt-default'),
    cid: conversationId(c.conversationId ?? 'conv-default'),
  };
}

async function runAclAllow(c: BaseCase): Promise<void> {
  const { pid, uid, site } = ids(c);
  const w = wire({ allow: true });
  try {
    const bundle = await w.loader.load({ site, userId: uid, userToken: 'tok', patientId: pid });
    expect(bundle.patient.id === pid, `expected patient.id=${pid}, got ${bundle.patient.id}`);
    expect(w.audit.denials.length === 0, 'expected zero denials on allow path');
    expect(w.fhir.calls.length === 1, `expected 1 FHIR call on cold cache, got ${w.fhir.calls.length}`);
    expect(w.fhir.calls[0]?.args[1] === 'tok', 'expected FHIR fetch to use the USER token');
  } finally {
    await w.redis.quit();
  }
}

async function runAclDeny(c: BaseCase): Promise<void> {
  const { pid, uid, site } = ids(c);
  const w = wire({ allow: false });
  try {
    let threwForbidden = false;
    try {
      await w.loader.load({ site, userId: uid, userToken: 'tok', patientId: pid });
    } catch (err) {
      threwForbidden = err instanceof ForbiddenError;
    }
    expect(threwForbidden, 'expected ForbiddenError on ACL deny');
    expect(
      w.audit.denials.length === 1,
      `expected 1 audit denial entry, got ${w.audit.denials.length}`,
    );
    expect(w.audit.denials[0]?.userId === uid, 'audit denial userId mismatch');
    expect(w.audit.denials[0]?.patientId === pid, 'audit denial patientId mismatch');
    expect(w.fhir.calls.length === 0, 'expected zero FHIR calls on ACL deny');
    const keys = await w.redis.keys('*');
    expect(keys.length === 0, `expected zero Redis keys on ACL deny, got ${JSON.stringify(keys)}`);
  } finally {
    await w.redis.quit();
  }
}

async function runCacheHit(c: BaseCase): Promise<void> {
  const { pid, uid, site } = ids(c);
  const w = wire({ allow: true });
  try {
    // Warm the cache.
    await w.loader.load({ site, userId: uid, userToken: 'tok', patientId: pid });
    w.fhir.calls.length = 0;
    w.audit.reset();
    // Hot read.
    const bundle = await w.loader.load({ site, userId: uid, userToken: 'tok', patientId: pid });
    expect(bundle.patient.id === pid, 'hit returned wrong patient');
    expect(w.fhir.calls.length === 0, `expected 0 FHIR calls on hit, got ${w.fhir.calls.length}`);
    expect(w.audit.hits.length === 1, 'expected 1 cache-hit audit entry');
    expect(w.audit.hits[0]?.layer === 'bundle', 'expected layer=bundle on hit');
  } finally {
    await w.redis.quit();
  }
}

async function runCacheMiss(c: BaseCase): Promise<void> {
  const { pid, uid, site } = ids(c);
  const w = wire({ allow: true });
  try {
    await w.loader.load({ site, userId: uid, userToken: 'tok', patientId: pid });
    expect(w.fhir.calls.length === 1, 'expected 1 FHIR call on cold miss');
    const raw = await w.redis.get(bundleCacheKey(site, pid));
    expect(raw !== null, 'expected cache populated after miss');
    const ttl = await w.redis.ttl(bundleCacheKey(site, pid));
    expect(ttl > 0, `expected positive TTL after miss, got ${ttl}`);
  } finally {
    await w.redis.quit();
  }
}

async function runStampede(c: BaseCase): Promise<void> {
  const { pid, uid, site } = ids(c);
  const w = wire({ allow: true });
  try {
    const original = w.fhir.fetchSummaryBundle.bind(w.fhir);
    const delay = c.fetchDelayMs ?? 25;
    w.fhir.fetchSummaryBundle = async (p, t) => {
      await new Promise((r) => setTimeout(r, delay));
      return original(p, t);
    };
    const concurrency = c.concurrency ?? 10;
    const bundles = await Promise.all(
      Array.from({ length: concurrency }, () =>
        w.loader.load({ site, userId: uid, userToken: 'tok', patientId: pid }),
      ),
    );
    expect(
      w.fhir.calls.length === 1,
      `single-flight expected exactly 1 FHIR call for ${concurrency} concurrent loads, got ${w.fhir.calls.length}`,
    );
    expect(bundles.length === concurrency, 'wrong result count');
    for (const b of bundles) expect(b.patient.id === pid, 'wrong patient in stampede result');
  } finally {
    await w.redis.quit();
  }
}

async function runTtlBundleDefault(c: BaseCase): Promise<void> {
  const { pid, uid, site } = ids(c);
  const w = wire({ allow: true });
  try {
    await w.loader.load({ site, userId: uid, userToken: 'tok', patientId: pid });
    const ttl = await w.redis.ttl(bundleCacheKey(site, pid));
    expect(ttl > 0 && ttl <= 600, `expected TTL in (0, 600], got ${ttl}`);
  } finally {
    await w.redis.quit();
  }
}

async function runTtlSummaryExplicit(c: BaseCase): Promise<void> {
  const { pid, uid, site, appt } = ids(c);
  const w = wire({ allow: true });
  try {
    const ttlSeconds = c.ttlSeconds ?? 1800;
    await w.summaryCache.set(site, uid, pid, appt, 'briefing prose', ttlSeconds);
    const ttl = await w.redis.ttl(summaryCacheKey(site, uid, pid, appt));
    expect(
      ttl > 0 && ttl <= ttlSeconds,
      `expected TTL in (0, ${ttlSeconds}], got ${ttl}`,
    );
    expect(
      (await w.summaryCache.get(site, uid, pid, appt)) === 'briefing prose',
      'summary value round-trip failed',
    );
  } finally {
    await w.redis.quit();
  }
}

async function runTtlConversationSliding(c: BaseCase): Promise<void> {
  const { pid, uid, site, appt, cid } = ids(c);
  const slidingWindowSeconds = c.slidingWindowSeconds ?? 1800;
  const w = wire({ allow: true, conversationOptions: { slidingWindowSeconds } });
  try {
    const state: ConversationState = {
      id: cid,
      patientId: pid,
      userId: uid,
      appointmentId: appt,
      siteId: site,
      messages: [],
      toolCalls: [],
      startedAt: new Date().toISOString(),
      lastActivityAt: new Date().toISOString(),
      ttlExpiresAt: new Date(Date.now() + slidingWindowSeconds * 1000).toISOString(),
    };
    await w.conversationStore.put(state);
    const initialTtl = await w.redis.ttl(conversationKey(cid));
    expect(initialTtl > 0 && initialTtl <= slidingWindowSeconds, 'initial TTL out of range');
    // Simulate time passing — drop the key's TTL, then touch and verify it bounces back.
    await w.redis.expire(conversationKey(cid), Math.max(1, Math.floor(slidingWindowSeconds / 4)));
    const drainedTtl = await w.redis.ttl(conversationKey(cid));
    expect(drainedTtl < slidingWindowSeconds, 'TTL did not drain as expected');
    await w.conversationStore.touch(cid);
    const refreshedTtl = await w.redis.ttl(conversationKey(cid));
    expect(
      refreshedTtl > drainedTtl,
      `expected sliding-window touch to extend TTL beyond drained=${drainedTtl}, got refreshed=${refreshedTtl}`,
    );
    expect(
      refreshedTtl <= slidingWindowSeconds,
      `refreshed TTL ${refreshedTtl} exceeds window ${slidingWindowSeconds}`,
    );
  } finally {
    await w.redis.quit();
  }
}

async function runKeyFormatBundle(c: BaseCase): Promise<void> {
  const { pid, uid, site } = ids(c);
  const expectedKey = c.expectedKey ?? bundleCacheKey(site, pid);
  const w = wire({ allow: true });
  try {
    await w.loader.load({ site, userId: uid, userToken: 'tok', patientId: pid });
    const keys = await w.redis.keys('*');
    expect(
      keys.length === 1 && keys[0] === expectedKey,
      `expected exactly [${expectedKey}], got ${JSON.stringify(keys)}`,
    );
  } finally {
    await w.redis.quit();
  }
}

async function runKeyFormatSummary(c: BaseCase): Promise<void> {
  const { pid, uid, site, appt } = ids(c);
  const expectedKey = c.expectedKey ?? summaryCacheKey(site, uid, pid, appt);
  const w = wire({ allow: true });
  try {
    await w.summaryCache.set(site, uid, pid, appt, 'briefing', 60);
    const keys = await w.redis.keys('*');
    expect(
      keys.length === 1 && keys[0] === expectedKey,
      `expected exactly [${expectedKey}], got ${JSON.stringify(keys)}`,
    );
  } finally {
    await w.redis.quit();
  }
}

const SCENARIOS: Record<string, (c: BaseCase) => Promise<void>> = {
  'acl-allow': runAclAllow,
  'acl-deny': runAclDeny,
  'cache-hit': runCacheHit,
  'cache-miss': runCacheMiss,
  stampede: runStampede,
  'ttl-bundle-default': runTtlBundleDefault,
  'ttl-summary-explicit': runTtlSummaryExplicit,
  'ttl-conversation-sliding': runTtlConversationSliding,
  'key-format-bundle': runKeyFormatBundle,
  'key-format-summary': runKeyFormatSummary,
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
  process.stdout.write('\n=== eval:cache report ===\n');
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
    `eval:cache crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
