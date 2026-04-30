/**
 * MockSummaryCache — in-memory SummaryCache for the Layer-2 briefing
 * cache.
 *
 * @package   AgentForge
 */

import type { SummaryCache } from '../../types/cache.ts';
import type {
  AppointmentId,
  PatientId,
  SiteId,
  UserId,
} from '../../types/ids.ts';

interface Entry {
  prose: string;
  expiresAt: number;
}

function key(
  site: SiteId,
  userId: UserId,
  patientId: PatientId,
  apptId: AppointmentId,
): string {
  return `summary:${site}:${userId}:${patientId}:${apptId}`;
}

export class MockSummaryCache implements SummaryCache {
  private readonly store = new Map<string, Entry>();
  public readonly calls: Array<{ method: string; key: string }> = [];

  async get(
    site: SiteId,
    userId: UserId,
    patientId: PatientId,
    apptId: AppointmentId,
  ): Promise<string | null> {
    const k = key(site, userId, patientId, apptId);
    this.calls.push({ method: 'get', key: k });
    const entry = this.store.get(k);
    if (!entry) return null;
    if (entry.expiresAt < Date.now()) {
      this.store.delete(k);
      return null;
    }
    return entry.prose;
  }

  async set(
    site: SiteId,
    userId: UserId,
    patientId: PatientId,
    apptId: AppointmentId,
    prose: string,
    ttlSeconds: number,
  ): Promise<void> {
    const k = key(site, userId, patientId, apptId);
    this.calls.push({ method: 'set', key: k });
    this.store.set(k, { prose, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async invalidate(
    site: SiteId,
    userId: UserId,
    patientId: PatientId,
    apptId: AppointmentId,
  ): Promise<void> {
    const k = key(site, userId, patientId, apptId);
    this.calls.push({ method: 'invalidate', key: k });
    this.store.delete(k);
  }

  reset(): void {
    this.store.clear();
    this.calls.length = 0;
  }

  size(): number {
    return this.store.size;
  }
}
