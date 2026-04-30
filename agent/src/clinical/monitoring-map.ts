/**
 * Drug-class → monitoring-labs map.
 *
 * Each entry maps an RxNorm concept code (string) for a drug or drug class
 * to the list of labs that should be monitored for a patient on that drug.
 *
 * RxNorm codes used here are for the ingredient concept level (IN), not
 * clinical drug (SCD). Where a drug class rather than a single drug is the
 * appropriate unit of monitoring, the canonical RxNorm IN code for the most
 * common representative agent is used and aliases cover the class.
 *
 * Frequency is expressed in days (recommendedFrequencyDays). 0 = as needed /
 * symptom-driven only (no routine schedule).
 *
 * @package   AgentForge
 */

import type { MonitoringLabSpec } from '../types/knowledge.ts';

export interface MonitoringEntry {
  readonly rxnormCode: string;
  readonly drugName: string;
  /**
   * All aliases accepted by `monitoringLabsForDrug()`.
   * Lowercased; compared case-insensitively.
   */
  readonly aliases: ReadonlyArray<string>;
  readonly labs: ReadonlyArray<MonitoringLabSpec>;
}

export const MONITORING_ENTRIES: ReadonlyArray<MonitoringEntry> = [
  // ── Diabetes ────────────────────────────────────────────────────────────
  {
    rxnormCode: '6809',
    drugName: 'Metformin',
    aliases: ['metformin', 'glucophage'],
    labs: [
      {
        loincCode: '33914-3',
        display: 'eGFR',
        recommendedFrequencyDays: 365,
        rationale: 'Metformin is contraindicated if eGFR < 30 mL/min/1.73m²; hold if < 45 when contrast given. Annual renal function check recommended.',
      },
      {
        loincCode: '2132-9',
        display: 'Vitamin B12',
        recommendedFrequencyDays: 730,
        rationale: 'Metformin reduces vitamin B12 absorption; biennial monitoring recommended, especially in patients with peripheral neuropathy.',
      },
      {
        loincCode: '4548-4',
        display: 'Hemoglobin A1c',
        recommendedFrequencyDays: 90,
        rationale: 'Monitor glycaemic control every 3 months until at goal, then every 6 months.',
      },
    ],
  },
  {
    rxnormCode: '5856',
    drugName: 'Insulin',
    aliases: ['insulin', 'insulin glargine', 'insulin aspart', 'insulin detemir', 'insulin lispro', 'basaglar', 'lantus', 'humalog', 'novolog'],
    labs: [
      {
        loincCode: '4548-4',
        display: 'Hemoglobin A1c',
        recommendedFrequencyDays: 90,
        rationale: 'A1c every 3 months until at goal; every 6 months when stable.',
      },
      {
        loincCode: '2339-0',
        display: 'Glucose',
        recommendedFrequencyDays: 1,
        rationale: 'Daily self-monitoring of blood glucose; fasting level at each clinic visit.',
      },
    ],
  },

  // ── Cardiovascular ───────────────────────────────────────────────────────
  {
    rxnormCode: '11289',
    drugName: 'Warfarin',
    aliases: ['warfarin', 'coumadin', 'jantoven'],
    labs: [
      {
        loincCode: '34714-6',
        display: 'INR',
        recommendedFrequencyDays: 7,
        rationale: 'INR must be in therapeutic range (usually 2–3); weekly monitoring during initiation or dose adjustment, monthly when stable.',
      },
    ],
  },
  {
    rxnormCode: '29046',
    drugName: 'Lisinopril (ACE inhibitor)',
    aliases: ['lisinopril', 'enalapril', 'ramipril', 'benazepril', 'fosinopril', 'quinapril', 'perindopril', 'ace inhibitor', 'ace-inhibitor', 'acei'],
    labs: [
      {
        loincCode: '2823-3',
        display: 'Potassium',
        recommendedFrequencyDays: 180,
        rationale: 'ACE inhibitors can cause hyperkalaemia; check potassium 1–2 weeks after initiation/dose change, then every 3–6 months.',
      },
      {
        loincCode: '2160-0',
        display: 'Creatinine',
        recommendedFrequencyDays: 180,
        rationale: 'ACE inhibitors can raise creatinine; check renal function 1–2 weeks after initiation/dose change, then every 3–6 months.',
      },
      {
        loincCode: '33914-3',
        display: 'eGFR',
        recommendedFrequencyDays: 180,
        rationale: 'Monitor eGFR at initiation and periodically; a rise in creatinine > 30% warrants review.',
      },
    ],
  },
  {
    rxnormCode: '83367',
    drugName: 'Atorvastatin (Statin)',
    aliases: ['atorvastatin', 'rosuvastatin', 'simvastatin', 'pravastatin', 'lovastatin', 'fluvastatin', 'pitavastatin', 'statin', 'hmg-coa reductase inhibitor', 'lipitor', 'crestor', 'zocor'],
    labs: [
      {
        loincCode: '1742-6',
        display: 'ALT',
        recommendedFrequencyDays: 365,
        rationale: 'Liver function tests at baseline and annually; routine monitoring not required if no symptoms, but ALT > 3× ULN warrants dose reduction or discontinuation.',
      },
      {
        loincCode: '1920-8',
        display: 'AST',
        recommendedFrequencyDays: 365,
        rationale: 'AST at baseline and annually as part of liver function assessment.',
      },
      {
        loincCode: '2093-3',
        display: 'Total Cholesterol',
        recommendedFrequencyDays: 365,
        rationale: 'Lipid panel annually to assess response to statin therapy.',
      },
      {
        loincCode: '2089-1',
        display: 'LDL Cholesterol',
        recommendedFrequencyDays: 365,
        rationale: 'LDL goal depends on cardiovascular risk; annual monitoring when stable.',
      },
    ],
  },
  {
    rxnormCode: '19484',
    drugName: 'Metoprolol (Beta-blocker)',
    aliases: ['metoprolol', 'atenolol', 'carvedilol', 'bisoprolol', 'propranolol', 'labetalol', 'beta-blocker', 'beta blocker'],
    labs: [
      {
        loincCode: '6690-2',
        display: 'WBC',
        recommendedFrequencyDays: 0,
        rationale: 'No routine lab monitoring required for most beta-blockers. Symptom-driven blood count if agranulocytosis suspected (rare).',
      },
    ],
  },
  {
    rxnormCode: '3527',
    drugName: 'Digoxin',
    aliases: ['digoxin', 'digitalis', 'lanoxin'],
    labs: [
      {
        loincCode: '3968-5',
        display: 'Digoxin level',
        recommendedFrequencyDays: 180,
        rationale: 'Target trough 0.5–0.9 ng/mL; check level at steady state (≥7 days after initiation or dose change), then every 6 months.',
      },
      {
        loincCode: '2823-3',
        display: 'Potassium',
        recommendedFrequencyDays: 180,
        rationale: 'Hypokalaemia potentiates digoxin toxicity; monitor potassium regularly.',
      },
      {
        loincCode: '2160-0',
        display: 'Creatinine',
        recommendedFrequencyDays: 180,
        rationale: 'Digoxin is renally cleared; renal function guides dosing.',
      },
    ],
  },
  {
    rxnormCode: '34484',
    drugName: 'Amiodarone',
    aliases: ['amiodarone', 'cordarone', 'pacerone'],
    labs: [
      {
        loincCode: '3016-3',
        display: 'TSH',
        recommendedFrequencyDays: 180,
        rationale: 'Amiodarone causes both hypo- and hyperthyroidism; monitor TSH every 6 months.',
      },
      {
        loincCode: '1742-6',
        display: 'ALT',
        recommendedFrequencyDays: 180,
        rationale: 'Amiodarone is hepatotoxic; LFTs every 6 months.',
      },
      {
        loincCode: '1920-8',
        display: 'AST',
        recommendedFrequencyDays: 180,
        rationale: 'AST monitored alongside ALT as part of hepatic assessment on amiodarone.',
      },
    ],
  },

  // ── Psychiatry / Neurology ────────────────────────────────────────────────
  {
    rxnormCode: '6448',
    drugName: 'Lithium',
    aliases: ['lithium', 'lithobid', 'eskalith'],
    labs: [
      {
        loincCode: '3663-2',
        display: 'Lithium level',
        recommendedFrequencyDays: 90,
        rationale: 'Therapeutic range 0.6–1.2 mEq/L; check 12h post-dose. Monitor every 3–6 months when stable.',
      },
      {
        loincCode: '3016-3',
        display: 'TSH',
        recommendedFrequencyDays: 365,
        rationale: 'Lithium causes hypothyroidism in ~20% of patients; annual TSH monitoring.',
      },
      {
        loincCode: '2160-0',
        display: 'Creatinine',
        recommendedFrequencyDays: 180,
        rationale: 'Lithium is renally excreted; renal function every 6 months.',
      },
      {
        loincCode: '33914-3',
        display: 'eGFR',
        recommendedFrequencyDays: 180,
        rationale: 'Long-term lithium can cause nephropathy; eGFR every 6 months.',
      },
    ],
  },
  {
    rxnormCode: '9997',
    drugName: 'Valproate',
    aliases: ['valproate', 'valproic acid', 'divalproex', 'depakote', 'depakene'],
    labs: [
      {
        loincCode: '4092-3',
        display: 'Valproate level',
        recommendedFrequencyDays: 90,
        rationale: 'Therapeutic range 50–125 mcg/mL; measure trough. Check at steady state and every 3 months when stable.',
      },
      {
        loincCode: '1742-6',
        display: 'ALT',
        recommendedFrequencyDays: 90,
        rationale: 'Valproate is hepatotoxic; LFTs monthly for first 6 months, then quarterly.',
      },
      {
        loincCode: '6690-2',
        display: 'WBC',
        recommendedFrequencyDays: 90,
        rationale: 'Valproate can cause thrombocytopenia and leucopenia; CBC every 3 months.',
      },
      {
        loincCode: '777-3',
        display: 'Platelets',
        recommendedFrequencyDays: 90,
        rationale: 'Thrombocytopenia risk with valproate; platelet count every 3 months.',
      },
    ],
  },
  {
    rxnormCode: '2626',
    drugName: 'Clozapine',
    aliases: ['clozapine', 'clozaril', 'versacloz'],
    labs: [
      {
        loincCode: '751-8',
        display: 'ANC (Absolute Neutrophil Count)',
        recommendedFrequencyDays: 7,
        rationale: 'Clozapine-induced agranulocytosis is potentially fatal; mandatory ANC monitoring weekly for 26 weeks, then biweekly for 26 weeks, then monthly for life.',
      },
      {
        loincCode: '6690-2',
        display: 'WBC',
        recommendedFrequencyDays: 7,
        rationale: 'WBC required alongside ANC per REMS protocol.',
      },
    ],
  },

  // ── Rheumatology / Immunosuppression ─────────────────────────────────────
  {
    rxnormCode: '8806',
    drugName: 'Methotrexate',
    aliases: ['methotrexate', 'mtx', 'rheumatrex', 'trexall'],
    labs: [
      {
        loincCode: '6690-2',
        display: 'WBC',
        recommendedFrequencyDays: 30,
        rationale: 'Methotrexate causes myelosuppression; CBC monthly.',
      },
      {
        loincCode: '777-3',
        display: 'Platelets',
        recommendedFrequencyDays: 30,
        rationale: 'Thrombocytopenia risk; platelets monthly.',
      },
      {
        loincCode: '1742-6',
        display: 'ALT',
        recommendedFrequencyDays: 30,
        rationale: 'Methotrexate is hepatotoxic; LFTs monthly.',
      },
      {
        loincCode: '2160-0',
        display: 'Creatinine',
        recommendedFrequencyDays: 30,
        rationale: 'Methotrexate is renally excreted and nephrotoxic at high doses; monthly renal function.',
      },
    ],
  },
  {
    rxnormCode: '3002',
    drugName: 'Cyclosporine',
    aliases: ['cyclosporine', 'cyclosporin', 'ciclosporin', 'neoral', 'sandimmune', 'gengraf'],
    labs: [
      {
        loincCode: '20578-1',
        display: 'Cyclosporine level',
        recommendedFrequencyDays: 90,
        rationale: 'Narrow therapeutic index; trough level (C0) or 2h post-dose (C2) per protocol. Every 3 months when stable.',
      },
      {
        loincCode: '2160-0',
        display: 'Creatinine',
        recommendedFrequencyDays: 30,
        rationale: 'Cyclosporine nephrotoxicity; monthly creatinine.',
      },
      {
        loincCode: '33914-3',
        display: 'eGFR',
        recommendedFrequencyDays: 30,
        rationale: 'eGFR monthly to detect early nephrotoxicity.',
      },
    ],
  },
  {
    rxnormCode: '114194',
    drugName: 'Tacrolimus',
    aliases: ['tacrolimus', 'prograf', 'astagraf', 'envarsus', 'fk506'],
    labs: [
      {
        loincCode: '35548-7',
        display: 'Tacrolimus level',
        recommendedFrequencyDays: 90,
        rationale: 'Narrow therapeutic index; trough levels. Every 3 months when stable.',
      },
      {
        loincCode: '2160-0',
        display: 'Creatinine',
        recommendedFrequencyDays: 30,
        rationale: 'Tacrolimus nephrotoxicity; monthly creatinine monitoring.',
      },
    ],
  },

  // ── Endocrinology ─────────────────────────────────────────────────────────
  {
    rxnormCode: '10582',
    drugName: 'Levothyroxine',
    aliases: ['levothyroxine', 'synthroid', 'levoxyl', 't4 replacement', 'thyroid hormone'],
    labs: [
      {
        loincCode: '3016-3',
        display: 'TSH',
        recommendedFrequencyDays: 56,
        rationale: 'TSH 6–8 weeks after any dose change to confirm euthyroid state; annually when stable.',
      },
    ],
  },

  // ── Gout ──────────────────────────────────────────────────────────────────
  {
    rxnormCode: '519',
    drugName: 'Allopurinol',
    aliases: ['allopurinol', 'zyloprim', 'aloprim'],
    labs: [
      {
        loincCode: '3167-4',
        display: 'Uric acid',
        recommendedFrequencyDays: 180,
        rationale: 'Target uric acid < 6 mg/dL (< 5 mg/dL in tophaceous gout); every 6 months.',
      },
      {
        loincCode: '2160-0',
        display: 'Creatinine',
        recommendedFrequencyDays: 180,
        rationale: 'Allopurinol dose must be adjusted for renal impairment; eGFR every 6 months.',
      },
      {
        loincCode: '1742-6',
        display: 'ALT',
        recommendedFrequencyDays: 365,
        rationale: 'Allopurinol rarely causes hepatotoxicity; annual LFTs.',
      },
    ],
  },

  // ── HIV / Antivirals ──────────────────────────────────────────────────────
  {
    rxnormCode: '480167',
    drugName: 'Tenofovir (TDF/TAF, HIV NRTI)',
    aliases: ['tenofovir', 'tdf', 'taf', 'viread', 'descovy'],
    labs: [
      {
        loincCode: '2160-0',
        display: 'Creatinine',
        recommendedFrequencyDays: 180,
        rationale: 'Tenofovir can cause proximal tubular toxicity; creatinine every 6 months.',
      },
      {
        loincCode: '33914-3',
        display: 'eGFR',
        recommendedFrequencyDays: 180,
        rationale: 'eGFR every 6 months; discontinue if eGFR drops below threshold per guidelines.',
      },
    ],
  },

  // ── Anticoagulants (DOAC) ─────────────────────────────────────────────────
  {
    rxnormCode: '1599538',
    drugName: 'Apixaban (DOAC)',
    aliases: ['apixaban', 'rivaroxaban', 'dabigatran', 'edoxaban', 'eliquis', 'xarelto', 'pradaxa', 'doac', 'noac', 'direct oral anticoagulant'],
    labs: [
      {
        loincCode: '2160-0',
        display: 'Creatinine',
        recommendedFrequencyDays: 365,
        rationale: 'DOACs are renally cleared; annual creatinine to guide dose adjustment (especially dabigatran).',
      },
      {
        loincCode: '33914-3',
        display: 'eGFR',
        recommendedFrequencyDays: 365,
        rationale: 'eGFR annually; more frequent if CKD or elderly.',
      },
    ],
  },

  // ── Antiepileptics ────────────────────────────────────────────────────────
  {
    rxnormCode: '28439',
    drugName: 'Phenytoin',
    aliases: ['phenytoin', 'dilantin', 'phenytek'],
    labs: [
      {
        loincCode: '6690-2',
        display: 'WBC',
        recommendedFrequencyDays: 365,
        rationale: 'Phenytoin can rarely cause agranulocytosis; annual CBC.',
      },
      {
        loincCode: '1742-6',
        display: 'ALT',
        recommendedFrequencyDays: 365,
        rationale: 'Hepatotoxicity risk; annual LFTs.',
      },
    ],
  },

  // ── Corticosteroids ───────────────────────────────────────────────────────
  {
    rxnormCode: '2878',
    drugName: 'Prednisone (systemic corticosteroid)',
    aliases: ['prednisone', 'prednisolone', 'methylprednisolone', 'dexamethasone', 'corticosteroid', 'steroid'],
    labs: [
      {
        loincCode: '2339-0',
        display: 'Glucose',
        recommendedFrequencyDays: 90,
        rationale: 'Corticosteroids cause hyperglycaemia; glucose monitoring especially in patients with diabetes or pre-diabetes.',
      },
      {
        loincCode: '17861-6',
        display: 'Calcium',
        recommendedFrequencyDays: 365,
        rationale: 'Long-term corticosteroids cause hypercalciuria and bone loss; calcium annually.',
      },
      {
        loincCode: '2823-3',
        display: 'Potassium',
        recommendedFrequencyDays: 180,
        rationale: 'Corticosteroids can cause hypokalaemia; potassium every 6 months with chronic use.',
      },
    ],
  },
];

export type MonitoringIndex = ReadonlyMap<string, ReadonlyArray<MonitoringLabSpec>>;

function normaliseKey(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Build lookup map: rxnormCode → labs.
 * Also builds alias entries so callers can use normalised drug names.
 */
export function buildMonitoringIndex(entries: ReadonlyArray<MonitoringEntry>): MonitoringIndex {
  const index = new Map<string, ReadonlyArray<MonitoringLabSpec>>();
  for (const entry of entries) {
    index.set(entry.rxnormCode, entry.labs);
    for (const alias of entry.aliases) {
      const key = normaliseKey(alias);
      if (!index.has(key)) {
        index.set(key, entry.labs);
      }
    }
  }
  return index;
}

/** Module-level singleton index. */
export const MONITORING_INDEX: MonitoringIndex = buildMonitoringIndex(MONITORING_ENTRIES);

/**
 * Return the monitoring lab specs for a given drug, identified by RxNorm
 * code or normalised drug name alias. Returns an empty array (never throws)
 * if the drug is not in the map.
 */
export function monitoringLabsForDrug(rxnormCode: string): ReadonlyArray<MonitoringLabSpec> {
  const key = normaliseKey(rxnormCode);
  return MONITORING_INDEX.get(key) ?? [];
}
