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
}
