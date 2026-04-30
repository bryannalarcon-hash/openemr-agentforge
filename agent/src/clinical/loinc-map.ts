/**
 * LOINC map — hand-curated lookup of common lab-test names to LOINC codes.
 *
 * Each entry includes a canonical LOINC code, a canonical display string, and
 * a list of synonyms (canonical name + aliases, all lowercased for
 * case-insensitive lookup). Every entry has ≥2 synonyms per PRD §6 S2.
 *
 * @package   AgentForge
 */

export interface LoincEntry {
  readonly code: string;
  readonly display: string;
  /** All synonyms, lowercased. Used to build the lookup index. */
  readonly synonyms: ReadonlyArray<string>;
}

/**
 * The raw LOINC map table. 50+ entries covering common outpatient labs.
 *
 * Resolution is case-insensitive and whitespace-normalised; the index is
 * built once at module initialisation by `buildLoincIndex()`.
 */
export const LOINC_ENTRIES: ReadonlyArray<LoincEntry> = [
  // ── Glycaemic control ──────────────────────────────────────────────────
  {
    code: '4548-4',
    display: 'Hemoglobin A1c/Hemoglobin.total in Blood',
    synonyms: ['hemoglobin a1c', 'a1c', 'hba1c', 'glycated hemoglobin', 'glycosylated hemoglobin', 'glycohemoglobin', 'hgba1c'],
  },
  {
    code: '2339-0',
    display: 'Glucose [Mass/volume] in Blood',
    synonyms: ['glucose', 'blood glucose', 'serum glucose', 'fasting glucose', 'plasma glucose'],
  },
  {
    code: '1558-6',
    display: 'Fasting glucose [Mass/volume] in Serum or Plasma',
    synonyms: ['fasting glucose serum', 'fbs', 'fasting blood sugar', 'fbg'],
  },

  // ── Lipid panel ────────────────────────────────────────────────────────
  {
    code: '2089-1',
    display: 'Cholesterol in LDL [Mass/volume] in Serum or Plasma',
    synonyms: ['ldl', 'ldl cholesterol', 'ldl-c', 'low-density lipoprotein', 'low density lipoprotein cholesterol'],
  },
  {
    code: '2085-9',
    display: 'Cholesterol in HDL [Mass/volume] in Serum or Plasma',
    synonyms: ['hdl', 'hdl cholesterol', 'hdl-c', 'high-density lipoprotein', 'high density lipoprotein cholesterol'],
  },
  {
    code: '2571-8',
    display: 'Triglycerides [Mass/volume] in Serum or Plasma',
    synonyms: ['triglycerides', 'tg', 'trigs', 'trig', 'triglyceride'],
  },
  {
    code: '2093-3',
    display: 'Cholesterol [Mass/volume] in Serum or Plasma',
    synonyms: ['total cholesterol', 'cholesterol', 'chol', 'tc'],
  },
  {
    code: '13457-7',
    display: 'Cholesterol in LDL [Mass/volume] in Serum or Plasma by calculation',
    synonyms: ['ldl calculated', 'ldl calc', 'calculated ldl', 'ldl by friedewald'],
  },

  // ── Basic Metabolic Panel (BMP) ────────────────────────────────────────
  {
    code: '3094-0',
    display: 'Urea nitrogen [Mass/volume] in Serum or Plasma',
    synonyms: ['bun', 'blood urea nitrogen', 'urea nitrogen', 'serum bun'],
  },
  {
    code: '2160-0',
    display: 'Creatinine [Mass/volume] in Serum or Plasma',
    synonyms: ['creatinine', 'cr', 'serum creatinine', 'scr', 'creat'],
  },
  {
    code: '33914-3',
    display: 'Glomerular filtration rate/1.73 sq M.predicted [Volume Rate/Area] in Serum or Plasma by Creatinine-based formula (MDRD)',
    synonyms: ['egfr', 'gfr', 'estimated gfr', 'glomerular filtration rate', 'kidney function'],
  },
  {
    code: '2947-0',
    display: 'Sodium [Moles/volume] in Blood',
    synonyms: ['sodium', 'na', 'serum sodium', 'na+'],
  },
  {
    code: '2823-3',
    display: 'Potassium [Moles/volume] in Serum or Plasma',
    synonyms: ['potassium', 'k', 'serum potassium', 'k+'],
  },
  {
    code: '2075-0',
    display: 'Chloride [Moles/volume] in Serum or Plasma',
    synonyms: ['chloride', 'cl', 'serum chloride', 'cl-'],
  },
  {
    code: '2028-9',
    display: 'Carbon dioxide, total [Moles/volume] in Serum or Plasma',
    synonyms: ['co2', 'bicarbonate', 'total co2', 'bicarb', 'tco2', 'carbon dioxide'],
  },
  {
    code: '17861-6',
    display: 'Calcium [Mass/volume] in Serum or Plasma',
    synonyms: ['calcium', 'ca', 'serum calcium', 'total calcium'],
  },

  // ── Comprehensive Metabolic Panel extras ──────────────────────────────
  {
    code: '1751-7',
    display: 'Albumin [Mass/volume] in Serum or Plasma',
    synonyms: ['albumin', 'alb', 'serum albumin'],
  },
  {
    code: '2885-2',
    display: 'Protein [Mass/volume] in Serum or Plasma',
    synonyms: ['total protein', 'protein', 'tp', 'serum protein', 'serum total protein'],
  },
  {
    code: '1920-8',
    display: 'Aspartate aminotransferase [Enzymatic activity/volume] in Serum or Plasma',
    synonyms: ['ast', 'aspartate aminotransferase', 'sgot', 'aspartate transaminase'],
  },
  {
    code: '1742-6',
    display: 'Alanine aminotransferase [Enzymatic activity/volume] in Serum or Plasma',
    synonyms: ['alt', 'alanine aminotransferase', 'sgpt', 'alanine transaminase'],
  },
  {
    code: '6768-6',
    display: 'Alkaline phosphatase [Enzymatic activity/volume] in Serum or Plasma',
    synonyms: ['alkaline phosphatase', 'alp', 'alk phos', 'alkphos'],
  },
  {
    code: '1975-2',
    display: 'Bilirubin.total [Mass/volume] in Serum or Plasma',
    synonyms: ['total bilirubin', 'bilirubin', 'tbili', 't bili', 'total bili'],
  },
  {
    code: '1968-7',
    display: 'Bilirubin.direct [Mass/volume] in Serum or Plasma',
    synonyms: ['direct bilirubin', 'direct bili', 'conjugated bilirubin'],
  },

  // ── CBC ────────────────────────────────────────────────────────────────
  {
    code: '6690-2',
    display: 'Leukocytes [#/volume] in Blood by Automated count',
    synonyms: ['wbc', 'white blood cell', 'white blood count', 'leukocytes', 'white cells'],
  },
  {
    code: '789-8',
    display: 'Erythrocytes [#/volume] in Blood by Automated count',
    synonyms: ['rbc', 'red blood cell', 'red blood count', 'erythrocytes', 'red cells'],
  },
  {
    code: '718-7',
    display: 'Hemoglobin [Mass/volume] in Blood',
    synonyms: ['hemoglobin', 'hgb', 'hb', 'haemoglobin'],
  },
  {
    code: '4544-3',
    display: 'Hematocrit [Volume Fraction] of Blood by Automated count',
    synonyms: ['hematocrit', 'hct', 'packed cell volume', 'pcv', 'haematocrit'],
  },
  {
    code: '777-3',
    display: 'Platelets [#/volume] in Blood by Automated count',
    synonyms: ['platelets', 'plt', 'platelet count', 'thrombocytes'],
  },
  {
    code: '787-2',
    display: 'MCV [Entitic volume] by Automated count',
    synonyms: ['mcv', 'mean corpuscular volume', 'mean cell volume'],
  },
  {
    code: '28539-5',
    display: 'MCH [Entitic mass] by Automated count',
    synonyms: ['mch', 'mean corpuscular hemoglobin', 'mean cell hemoglobin'],
  },
  {
    code: '28540-3',
    display: 'MCHC [Mass/volume] by Automated count',
    synonyms: ['mchc', 'mean corpuscular hemoglobin concentration', 'mean cell hemoglobin concentration'],
  },

  // ── Thyroid ────────────────────────────────────────────────────────────
  {
    code: '3016-3',
    display: 'Thyrotropin [Units/volume] in Serum or Plasma',
    synonyms: ['tsh', 'thyroid stimulating hormone', 'thyrotropin', 'thyroid-stimulating hormone'],
  },
  {
    code: '3024-7',
    display: 'Thyroxine (T4) free [Mass/volume] in Serum or Plasma',
    synonyms: ['free t4', 'ft4', 'free thyroxine', 't4 free', 'thyroxine free'],
  },
  {
    code: '3051-3',
    display: 'Triiodothyronine (T3) free [Mass/volume] in Serum or Plasma',
    synonyms: ['free t3', 'ft3', 'free triiodothyronine', 't3 free', 'triiodothyronine free'],
  },
  {
    code: '3026-2',
    display: 'Thyroxine (T4) [Mass/volume] in Serum or Plasma',
    synonyms: ['t4', 'total t4', 'thyroxine', 'total thyroxine'],
  },

  // ── Coagulation ────────────────────────────────────────────────────────
  {
    code: '5902-2',
    display: 'Prothrombin time (PT)',
    synonyms: ['pt', 'prothrombin time', 'protime'],
  },
  {
    code: '34714-6',
    display: 'INR in Platelet poor plasma by Coagulation assay',
    synonyms: ['inr', 'international normalized ratio', 'pt inr', 'inr pt'],
  },
  {
    code: '3173-2',
    display: 'aPTT in Platelet poor plasma by Coagulation assay',
    synonyms: ['ptt', 'aptt', 'partial thromboplastin time', 'activated partial thromboplastin time', 'activated ptt'],
  },

  // ── Vitamins & Micronutrients ──────────────────────────────────────────
  {
    code: '14635-7',
    display: 'Vitamin D [Units/volume] in Serum or Plasma',
    synonyms: ['vitamin d', '25-oh vitamin d', '25-hydroxyvitamin d', '25ohd', 'calcidiol', 'vitamin d 25-oh'],
  },
  {
    code: '2284-8',
    display: 'Ferritin [Mass/volume] in Serum or Plasma',
    synonyms: ['ferritin', 'serum ferritin'],
  },
  {
    code: '2132-9',
    display: 'Vitamin B12 [Mass/volume] in Serum or Plasma',
    synonyms: ['b12', 'vitamin b12', 'cobalamin', 'cyanocobalamin'],
  },
  {
    code: '2284-8',
    display: 'Folate [Mass/volume] in Serum or Plasma',
    synonyms: ['folate', 'folic acid', 'serum folate', 'vitamin b9'],
  },
  {
    code: '2498-4',
    display: 'Iron [Mass/volume] in Serum or Plasma',
    synonyms: ['iron', 'serum iron', 'fe'],
  },
  {
    code: '2502-3',
    display: 'Iron binding capacity [Mass/volume] in Serum or Plasma',
    synonyms: ['tibc', 'total iron binding capacity', 'iron binding capacity'],
  },

  // ── Renal / Special labs ───────────────────────────────────────────────
  {
    code: '2161-8',
    display: 'Creatinine [Mass/volume] in Urine',
    synonyms: ['urine creatinine', 'creatinine urine'],
  },
  {
    code: '14959-1',
    display: 'Microalbumin/Creatinine [Mass Ratio] in Urine',
    synonyms: ['uacr', 'albumin creatinine ratio', 'microalbumin creatinine ratio', 'acr urine'],
  },
  {
    code: '21059-1',
    display: 'Albumin [Mass/volume] in Urine',
    synonyms: ['urine albumin', 'microalbumin', 'albumin urine'],
  },
  {
    code: '3167-4',
    display: 'Uric acid [Mass/volume] in Serum or Plasma',
    synonyms: ['uric acid', 'urate', 'serum uric acid'],
  },
  {
    code: '1988-5',
    display: 'C reactive protein [Mass/volume] in Serum or Plasma',
    synonyms: ['crp', 'c-reactive protein', 'c reactive protein', 'crp high sensitivity', 'hs-crp'],
  },
  {
    code: '26464-8',
    display: 'Leukocytes [#/volume] in Blood',
    synonyms: ['wbc differential', 'cbc with differential', 'cbc diff'],
  },

  // ── Cardiac markers ───────────────────────────────────────────────────
  {
    code: '10839-9',
    display: 'Troponin I.cardiac [Mass/volume] in Serum or Plasma',
    synonyms: ['troponin', 'troponin i', 'cardiac troponin', 'tnti'],
  },
  {
    code: '33762-6',
    display: 'NT-proBNP [Mass/volume] in Serum or Plasma',
    synonyms: ['nt-probnp', 'ntprobnp', 'bnp', 'brain natriuretic peptide', 'n-terminal pro-bnp'],
  },

  // ── Drug levels ───────────────────────────────────────────────────────
  {
    code: '3663-2',
    display: 'Lithium [Moles/volume] in Serum or Plasma',
    synonyms: ['lithium level', 'lithium', 'li level', 'serum lithium'],
  },
  {
    code: '4092-3',
    display: 'Valproate [Mass/volume] in Serum or Plasma',
    synonyms: ['valproate level', 'valproic acid', 'valproate', 'depakote level'],
  },
  {
    code: '3968-5',
    display: 'Digoxin [Mass/volume] in Serum or Plasma',
    synonyms: ['digoxin level', 'digoxin', 'digitalis level'],
  },
  {
    code: '20578-1',
    display: 'Cyclosporine [Mass/volume] in Blood',
    synonyms: ['cyclosporine level', 'cyclosporine', 'cyclosporin', 'csa level'],
  },
  {
    code: '35548-7',
    display: 'Tacrolimus [Mass/volume] in Blood',
    synonyms: ['tacrolimus level', 'tacrolimus', 'fk506 level', 'prograf level'],
  },

  // ── Haematology special ───────────────────────────────────────────────
  {
    code: '751-8',
    display: 'Neutrophils [#/volume] in Blood by Automated count',
    synonyms: ['anc', 'absolute neutrophil count', 'neutrophils', 'neutrophil count'],
  },
  {
    code: '736-9',
    display: 'Lymphocytes [#/volume] in Blood by Automated count',
    synonyms: ['lymphocytes', 'lymphocyte count', 'anl'],
  },

  // ── Pancreatic ────────────────────────────────────────────────────────
  {
    code: '1798-8',
    display: 'Amylase [Enzymatic activity/volume] in Serum or Plasma',
    synonyms: ['amylase', 'serum amylase'],
  },
  {
    code: '2324-2',
    display: 'Lipase [Enzymatic activity/volume] in Serum or Plasma',
    synonyms: ['lipase', 'serum lipase'],
  },
];

export type LoincIndex = ReadonlyMap<string, { code: string; display: string }>;

function normaliseKey(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Build a flat lookup map keyed by normalised synonym → {code, display}.
 * Called once at module load time; the result is immutable.
 */
export function buildLoincIndex(entries: ReadonlyArray<LoincEntry>): LoincIndex {
  const index = new Map<string, { code: string; display: string }>();
  for (const entry of entries) {
    const payload = { code: entry.code, display: entry.display };
    for (const synonym of entry.synonyms) {
      const key = normaliseKey(synonym);
      if (!index.has(key)) {
        index.set(key, payload);
      }
    }
    // Also index by display name
    const displayKey = normaliseKey(entry.display);
    if (!index.has(displayKey)) {
      index.set(displayKey, payload);
    }
  }
  return index;
}

/** Module-level singleton index (built once). */
export const LOINC_INDEX: LoincIndex = buildLoincIndex(LOINC_ENTRIES);

/**
 * Resolve a free-text lab name to a {code, display} pair, or null if unknown.
 * Matching is case-insensitive and whitespace-normalised.
 */
export function resolveLoinc(name: string): { code: string; display: string } | null {
  const key = normaliseKey(name);
  return LOINC_INDEX.get(key) ?? null;
}
