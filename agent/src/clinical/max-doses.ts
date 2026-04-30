/**
 * Drug → maximum safe daily dose map.
 *
 * Each entry specifies the FDA maximum recommended daily dose for a drug,
 * with the source string per PRD §6 S2 ("FDA label, accessed YYYY-MM-DD").
 *
 * RxNorm codes match those used in monitoring-map.ts (ingredient level, IN).
 *
 * Units follow the FDA label convention (mg/day unless noted).
 *
 * @package   AgentForge
 */

import type { MaxDoseSpec } from '../types/knowledge.ts';

export interface MaxDoseEntry {
  readonly rxnormCode: string;
  readonly aliases: ReadonlyArray<string>;
  readonly spec: MaxDoseSpec;
}

const SOURCE_DATE = 'FDA label, accessed 2026-04-30';

export const MAX_DOSE_ENTRIES: ReadonlyArray<MaxDoseEntry> = [
  // ── Diabetes ────────────────────────────────────────────────────────────
  {
    rxnormCode: '6809',
    aliases: ['metformin', 'glucophage'],
    spec: {
      drugName: 'Metformin',
      maxDailyDose: { value: 2550, unit: 'mg/day' },
      source: SOURCE_DATE,
    },
  },
  {
    rxnormCode: '5856',
    aliases: ['insulin', 'insulin glargine', 'insulin aspart'],
    spec: {
      drugName: 'Insulin (all formulations)',
      maxDailyDose: { value: 0, unit: 'units/day' },
      source: `${SOURCE_DATE} — No absolute maximum; dose individualised to glycaemic target per FDA labeling.`,
    },
  },

  // ── Cardiovascular ───────────────────────────────────────────────────────
  {
    rxnormCode: '11289',
    aliases: ['warfarin', 'coumadin'],
    spec: {
      drugName: 'Warfarin',
      maxDailyDose: { value: 10, unit: 'mg/day' },
      source: `${SOURCE_DATE} — No stated absolute maximum; individualised by INR target. 10 mg/day is the typical upper maintenance dose per labeling.`,
    },
  },
  {
    rxnormCode: '29046',
    aliases: ['lisinopril'],
    spec: {
      drugName: 'Lisinopril',
      maxDailyDose: { value: 80, unit: 'mg/day' },
      source: SOURCE_DATE,
    },
  },
  {
    rxnormCode: '83367',
    aliases: ['atorvastatin', 'lipitor'],
    spec: {
      drugName: 'Atorvastatin',
      maxDailyDose: { value: 80, unit: 'mg/day' },
      source: SOURCE_DATE,
    },
  },
  {
    rxnormCode: '301542',
    aliases: ['rosuvastatin', 'crestor'],
    spec: {
      drugName: 'Rosuvastatin',
      maxDailyDose: { value: 40, unit: 'mg/day' },
      source: SOURCE_DATE,
    },
  },
  {
    rxnormCode: '36567',
    aliases: ['simvastatin', 'zocor'],
    spec: {
      drugName: 'Simvastatin',
      maxDailyDose: { value: 40, unit: 'mg/day' },
      source: `${SOURCE_DATE} — FDA 2011 label restriction limits new patients to ≤40 mg/day due to myopathy risk; 80 mg only for established patients.`,
    },
  },
  {
    rxnormCode: '19484',
    aliases: ['metoprolol succinate', 'metoprolol tartrate', 'metoprolol'],
    spec: {
      drugName: 'Metoprolol succinate (extended-release)',
      maxDailyDose: { value: 400, unit: 'mg/day' },
      source: SOURCE_DATE,
    },
  },
  {
    rxnormCode: '3527',
    aliases: ['digoxin', 'lanoxin'],
    spec: {
      drugName: 'Digoxin',
      maxDailyDose: { value: 0.5, unit: 'mg/day' },
      source: `${SOURCE_DATE} — Maximum maintenance dose typically 0.125–0.25 mg/day; up to 0.5 mg/day in rare cases per labeling.`,
    },
  },
  {
    rxnormCode: '34484',
    aliases: ['amiodarone', 'cordarone'],
    spec: {
      drugName: 'Amiodarone',
      maxDailyDose: { value: 400, unit: 'mg/day' },
      source: `${SOURCE_DATE} — Loading dose up to 800–1600 mg/day for 1–3 weeks; maintenance dose 100–400 mg/day.`,
    },
  },

  // ── Psychiatry / Neurology ────────────────────────────────────────────────
  {
    rxnormCode: '6448',
    aliases: ['lithium', 'lithobid'],
    spec: {
      drugName: 'Lithium carbonate',
      maxDailyDose: { value: 2400, unit: 'mg/day' },
      source: `${SOURCE_DATE} — Dose titrated to serum levels (0.6–1.2 mEq/L); 2400 mg/day is the labelled maximum.`,
    },
  },
  {
    rxnormCode: '9997',
    aliases: ['valproate', 'valproic acid', 'divalproex', 'depakote'],
    spec: {
      drugName: 'Valproic acid / Valproate',
      maxDailyDose: { value: 60, unit: 'mg/kg/day' },
      source: `${SOURCE_DATE} — For epilepsy: 60 mg/kg/day; typical adult maximum 3000–4000 mg/day; individualised by serum levels.`,
    },
  },
  {
    rxnormCode: '2626',
    aliases: ['clozapine', 'clozaril'],
    spec: {
      drugName: 'Clozapine',
      maxDailyDose: { value: 900, unit: 'mg/day' },
      source: SOURCE_DATE,
    },
  },

  // ── Rheumatology / Immunosuppression ─────────────────────────────────────
  {
    rxnormCode: '8806',
    aliases: ['methotrexate', 'mtx'],
    spec: {
      drugName: 'Methotrexate (low-dose, rheumatoid arthritis)',
      maxDailyDose: { value: 25, unit: 'mg/week' },
      source: `${SOURCE_DATE} — For RA: 25 mg/week maximum. Oncology doses are much higher and dose-limited by toxicity.`,
    },
  },
  {
    rxnormCode: '3002',
    aliases: ['cyclosporine', 'neoral', 'sandimmune'],
    spec: {
      drugName: 'Cyclosporine',
      maxDailyDose: { value: 5, unit: 'mg/kg/day' },
      source: `${SOURCE_DATE} — For psoriasis/RA: 5 mg/kg/day; transplant doses higher, guided by drug levels.`,
    },
  },
  {
    rxnormCode: '114194',
    aliases: ['tacrolimus', 'prograf'],
    spec: {
      drugName: 'Tacrolimus',
      maxDailyDose: { value: 0.3, unit: 'mg/kg/day' },
      source: `${SOURCE_DATE} — Initial dose 0.1–0.3 mg/kg/day (renal transplant); individualised by trough levels.`,
    },
  },

  // ── Endocrinology ─────────────────────────────────────────────────────────
  {
    rxnormCode: '10582',
    aliases: ['levothyroxine', 'synthroid'],
    spec: {
      drugName: 'Levothyroxine',
      maxDailyDose: { value: 300, unit: 'mcg/day' },
      source: `${SOURCE_DATE} — No stated absolute maximum; doses > 300 mcg/day rarely needed and require clinical justification.`,
    },
  },

  // ── Gout ──────────────────────────────────────────────────────────────────
  {
    rxnormCode: '519',
    aliases: ['allopurinol', 'zyloprim'],
    spec: {
      drugName: 'Allopurinol',
      maxDailyDose: { value: 800, unit: 'mg/day' },
      source: SOURCE_DATE,
    },
  },

  // ── Anticoagulants (DOAC) ─────────────────────────────────────────────────
  {
    rxnormCode: '1599538',
    aliases: ['apixaban', 'eliquis'],
    spec: {
      drugName: 'Apixaban',
      maxDailyDose: { value: 10, unit: 'mg/day' },
      source: `${SOURCE_DATE} — 10 mg twice daily (20 mg/day) for initial VTE treatment for 7 days; standard AF dose 5 mg twice daily.`,
    },
  },
  {
    rxnormCode: '1114198',
    aliases: ['rivaroxaban', 'xarelto'],
    spec: {
      drugName: 'Rivaroxaban',
      maxDailyDose: { value: 30, unit: 'mg/day' },
      source: `${SOURCE_DATE} — 20 mg once daily for AF; 30 mg/day during initial DVT/PE treatment phase.`,
    },
  },

  // ── Antiepileptics ────────────────────────────────────────────────────────
  {
    rxnormCode: '28439',
    aliases: ['phenytoin', 'dilantin'],
    spec: {
      drugName: 'Phenytoin',
      maxDailyDose: { value: 600, unit: 'mg/day' },
      source: `${SOURCE_DATE} — Typical maintenance 300–400 mg/day; up to 600 mg/day; guided by serum levels (target 10–20 mcg/mL).`,
    },
  },
];

export type MaxDoseIndex = ReadonlyMap<string, MaxDoseSpec>;

function normaliseKey(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Build lookup map: rxnormCode and alias → MaxDoseSpec.
 */
export function buildMaxDoseIndex(entries: ReadonlyArray<MaxDoseEntry>): MaxDoseIndex {
  const index = new Map<string, MaxDoseSpec>();
  for (const entry of entries) {
    index.set(entry.rxnormCode, entry.spec);
    for (const alias of entry.aliases) {
      const key = normaliseKey(alias);
      if (!index.has(key)) {
        index.set(key, entry.spec);
      }
    }
  }
  return index;
}

/** Module-level singleton index. */
export const MAX_DOSE_INDEX: MaxDoseIndex = buildMaxDoseIndex(MAX_DOSE_ENTRIES);

/**
 * Return the max-dose spec for a given drug (RxNorm code or normalised
 * drug name), or null if the drug is not in the map.
 */
export function maxDoseFor(rxnormCode: string): MaxDoseSpec | null {
  const key = normaliseKey(rxnormCode);
  return MAX_DOSE_INDEX.get(key) ?? null;
}
