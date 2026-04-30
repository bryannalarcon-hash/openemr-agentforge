/**
 * MockBundleCache — in-memory Map-backed BundleCache with TTL accounting.
 * TTL is enforced lazily on read.
 *
 * @package   AgentForge
 */

import type { PatientBundle } from '../../types/bundle.ts';
import type { BundleCache } from '../../types/cache.ts';
import type { PatientId, SiteId } from '../../types/ids.ts';

interface Entry {
  bundle: PatientBundle;
  expiresAt: number;
}

function key(site: SiteId, patientId: PatientId): string {
  return `bundle:${site}:${patientId}`;
}

export class MockBundleCache implements BundleCache {
  private readonly store = new Map<string, Entry>();
  public readonly calls: Array<{ method: string; key: string }> = [];

  async get(site: SiteId, patientId: PatientId): Promise<PatientBundle | null> {
    const k = key(site, patientId);
    this.calls.push({ method: 'get', key: k });
    const entry = this.store.get(k);
    if (!entry) {
      return null;
    }
    if (entry.expiresAt < Date.now()) {
      this.store.delete(k);
      return null;
    }
    return entry.bundle;
  }

  async set(
    site: SiteId,
    patientId: PatientId,
    bundle: PatientBundle,
    ttlSeconds: number,
  ): Promise<void> {
    const k = key(site, patientId);
    this.calls.push({ method: 'set', key: k });
    this.store.set(k, { bundle, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async invalidate(site: SiteId, patientId: PatientId): Promise<void> {
    const k = key(site, patientId);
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
