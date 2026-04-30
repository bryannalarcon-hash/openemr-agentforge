/**
 * AuditLog interface + default Pino-backed implementation.
 *
 * Records two events the rest of S4 needs:
 *   - recordDenial(userId, patientId)        — emitted on AclGate denial.
 *   - recordCacheHit(userId, patientId, layer) — emitted on every L1 / L2 hit.
 *
 * The interface is deliberately narrow (no generic "log()" verb) so callers
 * can't slip auditable events through without surfacing the user / patient.
 *
 * @package   AgentForge
 */

import { pino, type Logger as PinoLogger } from 'pino';

import type { PatientId, UserId } from '../types/ids.ts';

export type CacheLayer = 'bundle' | 'summary' | 'conversation';

export interface AuditLog {
  recordDenial(userId: UserId, patientId: PatientId): void;
  recordCacheHit(userId: UserId, patientId: PatientId, layer: CacheLayer): void;
}

export interface PinoAuditLogOptions {
  /** Pre-constructed Pino logger; one is created via `pino()` if omitted. */
  logger?: PinoLogger;
}

export class PinoAuditLog implements AuditLog {
  private readonly logger: PinoLogger;

  constructor(options: PinoAuditLogOptions = {}) {
    this.logger = options.logger ?? pino({ name: 'agent.audit' });
  }

  recordDenial(userId: UserId, patientId: PatientId): void {
    this.logger.warn(
      { event: 'acl_denied', userId, patientId },
      'ACL denied patient access',
    );
  }

  recordCacheHit(
    userId: UserId,
    patientId: PatientId,
    layer: CacheLayer,
  ): void {
    this.logger.info(
      { event: 'cache_hit', userId, patientId, layer },
      'cache hit',
    );
  }
}

/**
 * Test/no-op AuditLog. Records every call to in-memory arrays so unit tests
 * can assert on them without needing a Pino transport hook.
 */
export class RecordingAuditLog implements AuditLog {
  public readonly denials: Array<{ userId: UserId; patientId: PatientId }> = [];
  public readonly hits: Array<{
    userId: UserId;
    patientId: PatientId;
    layer: CacheLayer;
  }> = [];

  recordDenial(userId: UserId, patientId: PatientId): void {
    this.denials.push({ userId, patientId });
  }

  recordCacheHit(
    userId: UserId,
    patientId: PatientId,
    layer: CacheLayer,
  ): void {
    this.hits.push({ userId, patientId, layer });
  }

  reset(): void {
    this.denials.length = 0;
    this.hits.length = 0;
  }
}
