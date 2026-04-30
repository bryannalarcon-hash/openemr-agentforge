/**
 * MockKnowledgeAssets — small subset of S2 sufficient for parallel-build
 * tests: 10 LOINC mappings (with synonyms), 5 monitoring specs, 5 max-dose
 * specs. The real S2 will replace this with the full curated dataset.
 *
 * @package   AgentForge
 */

import type {
  KnowledgeAssets,
  MaxDoseSpec,
  MonitoringLabSpec,
} from '../../types/knowledge.ts';

interface LoincEntry {
  code: string;
  display: string;
  synonyms: string[];
}

const LOINC: LoincEntry[] = [
  { code: '4548-4', display: 'Hemoglobin A1c/Hemoglobin.total in Blood', synonyms: ['a1c', 'hemoglobin a1c', 'hba1c', 'glycated hemoglobin'] },
  { code: '2160-0', display: 'Creatinine [Mass/volume] in Serum or Plasma', synonyms: ['creatinine', 'serum creatinine', 'cr'] },
  { code: '33914-3', display: 'Glomerular filtration rate', synonyms: ['egfr', 'gfr'] },
  { code: '6301-6', display: 'INR in Platelet poor plasma by Coagulation assay', synonyms: ['inr', 'international normalized ratio'] },
  { code: '85354-9', display: 'Blood pressure panel', synonyms: ['bp', 'blood pressure'] },
  { code: '2093-3', display: 'Cholesterol [Mass/volume] in Serum or Plasma', synonyms: ['total cholesterol', 'cholesterol'] },
  { code: '2089-1', display: 'LDL Cholesterol', synonyms: ['ldl', 'ldl cholesterol'] },
  { code: '2085-9', display: 'HDL Cholesterol', synonyms: ['hdl', 'hdl cholesterol'] },
  { code: '3016-3', display: 'Thyrotropin', synonyms: ['tsh', 'thyroid stimulating hormone'] },
  { code: '718-7', display: 'Hemoglobin', synonyms: ['hemoglobin', 'hgb', 'hb'] },
];

const LOINC_INDEX = new Map<string, { code: string; display: string }>();
for (const entry of LOINC) {
  LOINC_INDEX.set(entry.display.toLowerCase(), { code: entry.code, display: entry.display });
  for (const synonym of entry.synonyms) {
    LOINC_INDEX.set(synonym.toLowerCase(), { code: entry.code, display: entry.display });
  }
}

const MONITORING: Record<string, MonitoringLabSpec[]> = {
  // metformin
  '860975': [
    { loincCode: '4548-4', display: 'Hemoglobin A1c', recommendedFrequencyDays: 90, rationale: 'Glycemic control monitoring' },
    { loincCode: '2160-0', display: 'Serum creatinine', recommendedFrequencyDays: 365, rationale: 'Renal function check before dose escalation' },
  ],
  // lisinopril
  '314076': [
    { loincCode: '2160-0', display: 'Serum creatinine', recommendedFrequencyDays: 180, rationale: 'ACE-I renal monitoring' },
  ],
  // warfarin
  '855288': [
    { loincCode: '6301-6', display: 'INR', recommendedFrequencyDays: 30, rationale: 'Anticoagulation target maintenance' },
  ],
  // atorvastatin
  '617318': [
    { loincCode: '2093-3', display: 'Lipid panel', recommendedFrequencyDays: 365, rationale: 'Statin efficacy monitoring' },
  ],
  // amiodarone
  '5489': [
    { loincCode: '3016-3', display: 'TSH', recommendedFrequencyDays: 180, rationale: 'Amiodarone-induced thyroid dysfunction screening' },
  ],
};

const MAX_DOSES: Record<string, MaxDoseSpec> = {
  '860975': { drugName: 'metformin', maxDailyDose: { value: 2550, unit: 'mg' }, source: 'FDA label, accessed 2024-09-01' },
  '314076': { drugName: 'lisinopril', maxDailyDose: { value: 80, unit: 'mg' }, source: 'FDA label, accessed 2024-09-01' },
  '855288': { drugName: 'warfarin', maxDailyDose: { value: 10, unit: 'mg' }, source: 'FDA label, accessed 2024-09-01' },
  '617318': { drugName: 'atorvastatin', maxDailyDose: { value: 80, unit: 'mg' }, source: 'FDA label, accessed 2024-09-01' },
  '866427': { drugName: 'metoprolol tartrate', maxDailyDose: { value: 450, unit: 'mg' }, source: 'FDA label, accessed 2024-09-01' },
};

export class MockKnowledgeAssets implements KnowledgeAssets {
  resolveLoinc(name: string): { code: string; display: string } | null {
    return LOINC_INDEX.get(name.toLowerCase()) ?? null;
  }

  monitoringLabsForDrug(rxnormCode: string): MonitoringLabSpec[] {
    return MONITORING[rxnormCode] ?? [];
  }

  maxDoseFor(rxnormCode: string): MaxDoseSpec | null {
    return MAX_DOSES[rxnormCode] ?? null;
  }
}
