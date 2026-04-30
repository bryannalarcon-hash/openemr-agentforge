/**
 * Cache and ACL contracts (S4). The PatientContextLoader composes
 * AclGate.canView -> BundleCache.get -> FhirClient.fetchSummaryBundle
 * fallback. Storage backings (Redis, in-memory) live in S4; this file
 * exposes only the cross-subsystem surface.
 *
 * @package   AgentForge
 */

import type { PatientBundle } from './bundle.ts';
import type { ConversationState } from './conversation.ts';
import type {
  AppointmentId,
  ConversationId,
  PatientId,
  SiteId,
  UserId,
} from './ids.ts';

export interface BundleCache {
  get(site: SiteId, patientId: PatientId): Promise<PatientBundle | null>;
  set(
    site: SiteId,
    patientId: PatientId,
    bundle: PatientBundle,
    ttlSeconds: number,
  ): Promise<void>;
  invalidate(site: SiteId, patientId: PatientId): Promise<void>;
}

export interface SummaryCache {
  get(
    site: SiteId,
    userId: UserId,
    patientId: PatientId,
    apptId: AppointmentId,
  ): Promise<string | null>;
  set(
    site: SiteId,
    userId: UserId,
    patientId: PatientId,
    apptId: AppointmentId,
    prose: string,
    ttlSeconds: number,
  ): Promise<void>;
  invalidate(
    site: SiteId,
    userId: UserId,
    patientId: PatientId,
    apptId: AppointmentId,
  ): Promise<void>;
}

export interface ConversationStore {
  get(id: ConversationId): Promise<ConversationState | null>;
  put(state: ConversationState): Promise<void>;
  touch(id: ConversationId): Promise<void>;
}

export interface AclGate {
  canView(userToken: string, patientId: PatientId): Promise<boolean>;
}

export interface PatientContextLoader {
  load(args: {
    site: SiteId;
    userId: UserId;
    userToken: string;
    patientId: PatientId;
  }): Promise<PatientBundle>;
}
