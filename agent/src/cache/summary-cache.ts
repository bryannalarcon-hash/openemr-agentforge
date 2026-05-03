/**
 * Layer-2 SummaryCache (Redis-backed). Stores rendered briefing prose as
 * a plain string keyed exactly `summary:{site}:{userId}:{patientId}:{apptId}`.
 *
 * TTL is supplied per-call by the briefing service (typically: until the
 * appointment ends — see PRD §6 S4 #6).
 *
 * @package   AgentForge
 */

import type { SummaryCache } from '../types/cache.ts';
import type {
  AppointmentId,
  PatientId,
  SiteId,
  UserId,
} from '../types/ids.ts';
import type { RedisLike } from './redis-client.ts';

/**
 * Compose the canonical Redis key. Exported because the integration test
 * asserts on the exact key shape (PRD §6 S4 #5).
 */
export function summaryCacheKey(
  site: SiteId,
  userId: UserId,
  patientId: PatientId,
  apptId: AppointmentId,
): string {
  return `summary:${site}:${userId}:${patientId}:${apptId}`;
}

export class RedisSummaryCache implements SummaryCache {
  private readonly redis: RedisLike;

  constructor(redis: RedisLike) {
    this.redis = redis;
  }

  async get(
    site: SiteId,
    userId: UserId,
    patientId: PatientId,
    apptId: AppointmentId,
  ): Promise<string | null> {
    const key = summaryCacheKey(site, userId, patientId, apptId);
    const raw = await this.redis.get(key);
    return raw ?? null;
  }

  async set(
    site: SiteId,
    userId: UserId,
    patientId: PatientId,
    apptId: AppointmentId,
    prose: string,
    ttlSeconds: number,
  ): Promise<void> {
    const key = summaryCacheKey(site, userId, patientId, apptId);
    await this.redis.setex(key, ttlSeconds, prose);
  }

  async invalidate(
    site: SiteId,
    userId: UserId,
    patientId: PatientId,
    apptId: AppointmentId,
  ): Promise<void> {
    const key = summaryCacheKey(site, userId, patientId, apptId);
    await this.redis.del(key);
  }

  /**
   * Invalidate ALL summary entries for a patient (every user, every appt).
   * Used when patient data changes and the prewarm window stale-bound is
   * unacceptable — OpenEMR's write hook calls /invalidate/:patientId which
   * fans out to bundle.invalidate + this method.
   *
   * Uses Redis SCAN (not KEYS) so it doesn't block the server on large
   * keyspaces. Returns the number of keys deleted.
   */
  async invalidateForPatient(site: SiteId, patientId: PatientId): Promise<number> {
    const pattern = `summary:${site}:*:${patientId}:*`;
    let cursor = '0';
    let deleted = 0;
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
      cursor = next;
      if (keys.length > 0) {
        deleted += await this.redis.del(...keys);
      }
    } while (cursor !== '0');
    return deleted;
  }
}
