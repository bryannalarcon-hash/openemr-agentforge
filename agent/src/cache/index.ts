/**
 * Public barrel for the S4 cache layer + a `buildCacheLayer(deps)`
 * factory. Other subsystems consume the contracts via @agent/types and
 * the implementations via this module.
 *
 * @package   AgentForge
 */

import type { FhirClient } from '../types/fhir-client.ts';
import { type AuditLog, PinoAuditLog } from './audit-log.ts';
import { FhirAclGate, type FhirAclGateOptions } from './acl-gate.ts';
import {
  DEFAULT_BUNDLE_TTL_SECONDS,
  RedisBundleCache,
} from './bundle-cache.ts';
import {
  DEFAULT_CONVERSATION_TTL_SECONDS,
  RedisConversationStore,
  type RedisConversationStoreOptions,
} from './conversation-store.ts';
import {
  DefaultPatientContextLoader,
  type BundleProjector,
} from './patient-context-loader.ts';
import {
  createInMemoryRedisClient,
  createRedisClient,
  type RedisLike,
} from './redis-client.ts';
import { RedisSummaryCache } from './summary-cache.ts';

export {
  bundleCacheKey,
  DEFAULT_BUNDLE_TTL_SECONDS,
  RedisBundleCache,
} from './bundle-cache.ts';
export {
  conversationKey,
  DEFAULT_CONVERSATION_TTL_SECONDS,
  RedisConversationStore,
  type RedisConversationStoreOptions,
} from './conversation-store.ts';
export {
  RedisSummaryCache,
  summaryCacheKey,
} from './summary-cache.ts';
export {
  FhirAclGate,
  httpAclResolver,
  type AclProbeOutcome,
  type AclProbeResult,
  type AclResolver,
  type FhirAclGateOptions,
} from './acl-gate.ts';
export {
  PinoAuditLog,
  RecordingAuditLog,
  type AuditLog,
  type CacheLayer,
  type PinoAuditLogOptions,
} from './audit-log.ts';
export {
  DefaultPatientContextLoader,
  type BundleProjector,
  type PatientContextLoaderDeps,
} from './patient-context-loader.ts';
export {
  createInMemoryRedisClient,
  createRedisClient,
  type CreateRedisClientOptions,
  type RedisLike,
} from './redis-client.ts';

export interface CacheLayerComponents {
  redis: RedisLike;
  bundleCache: RedisBundleCache;
  summaryCache: RedisSummaryCache;
  conversationStore: RedisConversationStore;
  acl: FhirAclGate;
  audit: AuditLog;
  patientContextLoader: DefaultPatientContextLoader;
}

export interface BuildCacheLayerDeps {
  /** Pre-built Redis client. If omitted, one is constructed via `createRedisClient`. */
  redis?: RedisLike;
  /** ACL gate options forwarded to FhirAclGate (resolver / fhirBase). */
  acl: FhirAclGateOptions;
  /** FHIR client used by PatientContextLoader miss path. */
  fhir: FhirClient;
  /** Optional override for the AuditLog implementation. */
  audit?: AuditLog;
  /** Conversation TTL knobs. */
  conversation?: RedisConversationStoreOptions;
  /** Bundle TTL override (default: 600s). */
  bundleTtlSeconds?: number;
  /** Projection injection for the loader. */
  projector?: BundleProjector;
  /** When set, builds an in-memory Redis client (test/dev only). */
  useInMemoryRedis?: boolean;
  /** Optional tracer — propagated into PatientContextLoader for cache.bundle spans. */
  tracer?: import('../types/observability.ts').Tracer;
}

/**
 * Wire all S4 components together. Suitable as a one-stop factory at the
 * application composition root and from integration tests.
 */
export function buildCacheLayer(deps: BuildCacheLayerDeps): CacheLayerComponents {
  const redis =
    deps.redis ??
    (deps.useInMemoryRedis ? createInMemoryRedisClient() : createRedisClient());

  const bundleCache = new RedisBundleCache(redis);
  const summaryCache = new RedisSummaryCache(redis);
  const conversationStore = new RedisConversationStore(redis, deps.conversation ?? {});
  const acl = new FhirAclGate(deps.acl);
  const audit = deps.audit ?? new PinoAuditLog();

  const loaderDeps = {
    acl,
    bundleCache,
    fhir: deps.fhir,
    audit,
    bundleTtlSeconds: deps.bundleTtlSeconds ?? DEFAULT_BUNDLE_TTL_SECONDS,
    ...(deps.projector ? { projector: deps.projector } : {}),
    ...(deps.tracer ? { tracer: deps.tracer } : {}),
  };
  const patientContextLoader = new DefaultPatientContextLoader(loaderDeps);

  // Reference to silence "unused export" for the conversation default that
  // ships in the public barrel.
  void DEFAULT_CONVERSATION_TTL_SECONDS;

  return {
    redis,
    bundleCache,
    summaryCache,
    conversationStore,
    acl,
    audit,
    patientContextLoader,
  };
}
