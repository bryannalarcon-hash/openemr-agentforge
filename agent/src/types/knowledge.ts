/**
 * Knowledge-asset contracts (S2). Hand-curated clinical maps surfaced as a
 * read-only KnowledgeAssets interface; tools (S5) and verification (S6)
 * consume these to ground their answers in deterministic data.
 *
 * @package   AgentForge
 */

import type { Quantity } from './fhir.ts';

export interface MonitoringLabSpec {
  loincCode: string;
  display: string;
  recommendedFrequencyDays: number;
  rationale: string;
}

export interface MaxDoseSpec {
  drugName: string;
  maxDailyDose: Quantity;
  source: string;
}

export interface KnowledgeAssets {
  resolveLoinc(name: string): { code: string; display: string } | null;
  monitoringLabsForDrug(rxnormCode: string): MonitoringLabSpec[];
  maxDoseFor(rxnormCode: string): MaxDoseSpec | null;
}
