/**
 * PatientContextLoader (S4) — composes ACL → BundleCache → FhirClient.
 *
 * Per PRD §6 S4 (acceptance criteria 1-3, 7, 8) the load() flow MUST be:
 *   1. AclGate.canView(userToken, patientId) FIRST. Denial throws
 *      ForbiddenError, emits an audit-log denial entry, and never
 *      touches any cache.
 *   2. On approval, read BundleCache.get(site, patientId).
 *   3. On hit: emit recordCacheHit(layer='bundle') and return.
 *   4. On miss: call FhirClient.fetchSummaryBundle with the USER token
 *      (verification re-fetches must be attributed to the user, not the
 *      pre-warm system identity), project the RawBundle into a
 *      PatientBundle, write to cache with TTL, return.
 *   5. Concurrent miss-loads for the same key collapse via the
 *      BundleCache single-flight helper.
 *
 * The RawBundle → PatientBundle projection is injected so this module
 * doesn't take a hard dependency on S3's adapter; in production wiring
 * S3 supplies `assemblePatientBundle` (PRD §6 S3).
 *
 * @package   AgentForge
 */

import { projectBundle as defaultProjectBundle } from '../fixtures/mocks/mock-patient-context-loader.ts';
import type { PatientBundle } from '../types/bundle.ts';
import type {
  AclGate,
  PatientContextLoader,
} from '../types/cache.ts';
import { ForbiddenError } from '../types/errors.ts';
import type { FhirClient } from '../types/fhir-client.ts';
import type { RawBundle } from '../types/fhir.ts';
import type {
  PatientId,
  SiteId,
  UserId,
} from '../types/ids.ts';
import type { Tracer } from '../types/observability.ts';
import type { AuditLog } from './audit-log.ts';
import { DEFAULT_BUNDLE_TTL_SECONDS, RedisBundleCache } from './bundle-cache.ts';

/** Projection injection point — mirrors the S3 `assemblePatientBundle` signature. */
export type BundleProjector = (raw: RawBundle, site: SiteId) => PatientBundle;

export interface PatientContextLoaderDeps {
  acl: AclGate;
  bundleCache: RedisBundleCache;
  fhir: FhirClient;
  audit: AuditLog;
  /** Projection from raw FHIR Bundle to typed PatientBundle. */
  projector?: BundleProjector;
  /** TTL applied to bundles written on cache miss. Defaults to 600s. */
  bundleTtlSeconds?: number;
  /** Optional tracer — emits a `cache.bundle` span with `cacheHit` attribute. */
  tracer?: Tracer;
}

export class DefaultPatientContextLoader implements PatientContextLoader {
  private readonly acl: AclGate;
  private readonly bundleCache: RedisBundleCache;
  private readonly fhir: FhirClient;
  private readonly audit: AuditLog;
  private readonly projector: BundleProjector;
  private readonly bundleTtlSeconds: number;
  private readonly tracer: Tracer | undefined;

  constructor(deps: PatientContextLoaderDeps) {
    this.acl = deps.acl;
    this.bundleCache = deps.bundleCache;
    this.fhir = deps.fhir;
    this.audit = deps.audit;
    this.projector = deps.projector ?? defaultProjectBundle;
    this.bundleTtlSeconds = deps.bundleTtlSeconds ?? DEFAULT_BUNDLE_TTL_SECONDS;
    this.tracer = deps.tracer;
  }

  async load(args: {
    site: SiteId;
    userId: UserId;
    userToken: string;
    patientId: PatientId;
  }): Promise<PatientBundle> {
    const { site, userId, userToken, patientId } = args;

    // STEP 1 — ACL gate runs BEFORE any cache touch (acceptance #1).
    const allowed = await this.acl.canView(userToken, patientId);
    if (!allowed) {
      this.audit.recordDenial(userId, patientId);
      throw new ForbiddenError(
        `User ${userId} is not authorized to view patient ${patientId}`,
      );
    }

    // STEP 2 — cache check. Wrapped in a span so cacheHit appears as a
    // first-class metric in Langfuse (filter: cacheHit:false to surface
    // cold-load tail latency).
    const cacheSpan = this.tracer?.startSpan('cache.bundle', {
      cacheLayer: 'bundle',
    });
    const cacheStart = Date.now();
    const cached = await this.bundleCache.get(site, patientId);
    if (cached) {
      this.audit.recordCacheHit(userId, patientId, 'bundle');
      cacheSpan?.setAttribute('cacheHit', true);
      cacheSpan?.setAttribute('durationMs', Date.now() - cacheStart);
      cacheSpan?.setStatus('ok');
      cacheSpan?.end();
      return cached;
    }
    cacheSpan?.setAttribute('cacheHit', false);
    cacheSpan?.setAttribute('durationMs', Date.now() - cacheStart);
    cacheSpan?.setStatus('ok');
    cacheSpan?.end();

    // STEP 3 — single-flight miss path. Concurrent loaders collapse to
    // one fetchSummaryBundle call (acceptance #9).
    return this.bundleCache.getOrLoad(
      site,
      patientId,
      async () => {
        const raw = await this.fhir.fetchSummaryBundle(patientId, userToken);
        return this.projector(raw, site);
      },
      this.bundleTtlSeconds,
    );
  }
}
