/**
 * The Layer-1 cache value: a denormalized per-patient bundle that the agent
 * keeps in working memory for the duration of a chat turn.
 *
 * @package   AgentForge
 */

import type { SiteId } from './ids.ts';
import type {
  AllergySummary,
  ConditionSummary,
  EncounterSummary,
  MedicationSummary,
  ObservationSummary,
  PatientSummary,
} from './fhir.ts';

export interface PatientBundle {
  patient: PatientSummary;
  conditions: ConditionSummary[];
  medications: MedicationSummary[];
  allergies: AllergySummary[];
  observations: ObservationSummary[];
  encounters: EncounterSummary[];
  meta: {
    fetchedAt: string;
    site: SiteId;
    sourceVersionIds: Record<string, string>;
    ttlExpiresAt: string;
  };
}
