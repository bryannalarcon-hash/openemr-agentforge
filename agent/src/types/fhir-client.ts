/**
 * FHIR client contract (S3). Read-only by construction — write verbs throw
 * before issuing a network call. Returns RawBundle for callers that need
 * the original FHIR shape (the Adapter projects into summaries elsewhere).
 *
 * @package   AgentForge
 */

import type { RawBundle } from './fhir.ts';
import type { PatientId } from './ids.ts';

export interface FhirClient {
  fetchSummaryBundle(patientId: PatientId, token: string): Promise<RawBundle>;
  fetchResource<T = unknown>(
    resourceType: string,
    id: string,
    token: string,
  ): Promise<T>;
  search<T = unknown>(
    resourceType: string,
    params: Record<string, string>,
    token: string,
  ): Promise<RawBundle>;
}
