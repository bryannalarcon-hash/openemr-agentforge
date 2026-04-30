/**
 * Layer-1 BundleCache (Redis-backed). Stores serialized PatientBundle JSON
 * keyed exactly `bundle:{site}:{patientId}` with caller-supplied TTL.
 *
 * Adds a small single-flight collapsing helper so concurrent miss-fetch
 * cycles for the same key collapse to a single upstream call (PRD §6 S4
 * acceptance #9, ARCHITECTURE §4.2 — defense against thundering-herd
 * during chart-open spikes).
 *
 * @package   AgentForge
 */

import type { PatientBundle } from '../types/bundle.ts';
import type { BundleCache } from '../types/cache.ts';
import type { PatientId, SiteId } from '../types/ids.ts';
import type { RedisLike } from './redis-client.ts';

export const DEFAULT_BUNDLE_TTL_SECONDS = 600;

/**
 * Compose the canonical Redis key for a (site, patient) pair. Exported
 * because integration tests assert on the exact key shape (PRD §6 S4 #4).
 */
export function bundleCacheKey(site: SiteId, patientId: PatientId): string {
  return `bundle:${site}:${patientId}`;
}

export class RedisBundleCache implements BundleCache {
  /** In-flight fetches keyed by canonical Redis key, for single-flight collapsing. */
  private readonly inFlight = new Map<string, Promise<PatientBundle | null>>();
  private readonly redis: RedisLike;

  constructor(redis: RedisLike) {
    this.redis = redis;
  }

  async get(site: SiteId, patientId: PatientId): Promise<PatientBundle | null> {
    const key = bundleCacheKey(site, patientId);
    const raw = await this.redis.get(key);
    if (raw === null || raw === undefined) {
      return null;
    }
    return JSON.parse(raw) as PatientBundle;
  }

  async set(
    site: SiteId,
    patientId: PatientId,
    bundle: PatientBundle,
    ttlSeconds: number = DEFAULT_BUNDLE_TTL_SECONDS,
  ): Promise<void> {
    const key = bundleCacheKey(site, patientId);
    const payload = JSON.stringify(bundle);
    // SETEX guarantees TTL is applied atomically with the write.
    await this.redis.setex(key, ttlSeconds, payload);
  }

  async invalidate(site: SiteId, patientId: PatientId): Promise<void> {
    const key = bundleCacheKey(site, patientId);
    await this.redis.del(key);
  }

  /**
   * Single-flight collapsing read-through. If a cache miss triggers an
   * upstream `fetch`, concurrent callers for the same key wait on the
   * already-running promise instead of issuing parallel fetches.
   *
   * Behaviour:
   *  - Cache hit → returns cached value, no fetch.
   *  - Cache miss → first caller runs `fetch`, writes result with `ttlSeconds`,
   *    returns the value. Concurrent callers get the same promise.
   *  - Fetch failure → the in-flight slot is cleared so the next call retries.
   */
  async getOrLoad(
    site: SiteId,
    patientId: PatientId,
    fetch: () => Promise<PatientBundle>,
    ttlSeconds: number = DEFAULT_BUNDLE_TTL_SECONDS,
  ): Promise<PatientBundle> {
    const key = bundleCacheKey(site, patientId);

    const cached = await this.get(site, patientId);
    if (cached) {
      return cached;
    }

    const existing = this.inFlight.get(key);
    if (existing) {
      const result = await existing;
      if (result) {
        return result;
      }
      // existing fetch returned null somehow; fall through and re-fetch.
    }

    const promise: Promise<PatientBundle | null> = (async () => {
      try {
        const bundle = await fetch();
        await this.set(site, patientId, bundle, ttlSeconds);
        return bundle;
      } finally {
        this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, promise);

    const bundle = await promise;
    if (!bundle) {
      throw new Error(`BundleCache.getOrLoad: fetch returned no bundle for ${key}`);
    }
    return bundle;
  }
}
