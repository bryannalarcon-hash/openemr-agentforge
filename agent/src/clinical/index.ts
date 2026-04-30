/**
 * S2 Knowledge Assets — public barrel.
 *
 * Exports the `KnowledgeAssets` implementation and the `defaultKnowledgeAssets`
 * factory that wires the three clinical maps (LOINC, monitoring, max-dose).
 *
 * Usage:
 *   import { defaultKnowledgeAssets } from '@agent/types';  // from types barrel
 *   // or directly:
 *   import { defaultKnowledgeAssets } from 'src/clinical/index.ts';
 *
 * @package   AgentForge
 */

import type { KnowledgeAssets, MaxDoseSpec, MonitoringLabSpec } from '../types/knowledge.ts';

import { maxDoseFor } from './max-doses.ts';
import { monitoringLabsForDrug } from './monitoring-map.ts';
import { resolveLoinc } from './loinc-map.ts';

// Re-export sub-module internals for consumers that want fine-grained access.
export { LOINC_ENTRIES, LOINC_INDEX, buildLoincIndex, resolveLoinc } from './loinc-map.ts';
export { MONITORING_ENTRIES, MONITORING_INDEX, buildMonitoringIndex, monitoringLabsForDrug } from './monitoring-map.ts';
export { MAX_DOSE_ENTRIES, MAX_DOSE_INDEX, buildMaxDoseIndex, maxDoseFor } from './max-doses.ts';

/**
 * Concrete implementation of `KnowledgeAssets` backed by the three
 * hand-curated clinical maps.
 *
 * The class is `final` (no subclassing needed — the maps are static data).
 */
export class ClinicalKnowledgeAssets implements KnowledgeAssets {
  resolveLoinc(name: string): { code: string; display: string } | null {
    return resolveLoinc(name);
  }

  monitoringLabsForDrug(rxnormCode: string): MonitoringLabSpec[] {
    return [...monitoringLabsForDrug(rxnormCode)];
  }

  maxDoseFor(rxnormCode: string): MaxDoseSpec | null {
    return maxDoseFor(rxnormCode);
  }
}

/**
 * Factory that returns the singleton `KnowledgeAssets` instance.
 * All three maps are built once at module load time (deterministic, no I/O).
 */
let _instance: ClinicalKnowledgeAssets | undefined;

export function defaultKnowledgeAssets(): KnowledgeAssets {
  _instance ??= new ClinicalKnowledgeAssets();
  return _instance;
}

export default defaultKnowledgeAssets;
