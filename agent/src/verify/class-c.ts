/**
 * Class-C verification — rule engine. Parses the claim for a drug name +
 * daily dose, looks up the max-daily-dose specification from the
 * KnowledgeAssets registry (S2's `MockKnowledgeAssets` for parallel build),
 * and returns `pass: dose <= maxDailyDose`.
 *
 * Parse posture: tolerable false negatives. If we cannot extract a drug or
 * dose from the claim text, we return `{pass: true}` with reason
 * `'parse_skipped'` and DO NOT block. This matches PRD §6 S6 task 3 — Class
 * C is meant to catch obviously over-max doses, not to be the gatekeeper for
 * every medication mention.
 *
 * @package   AgentForge
 */

import type { Citation } from '../types/citations.ts';
import type { FhirClient } from '../types/fhir-client.ts';
import type { KnowledgeAssets, MaxDoseSpec } from '../types/knowledge.ts';
import type { ClaimVerification } from '../types/verify.ts';

export interface ParsedDose {
  readonly drug: string;
  /** Daily dose normalized to the unit specified in the claim. */
  readonly dailyDoseValue: number;
  readonly unit: string;
}

// Known frequencies → multiplier from per-dose to daily.
const FREQUENCY_MULTIPLIERS: ReadonlyArray<{ pattern: RegExp; multiplier: number }> = [
  { pattern: /\b(qid|four\s+times\s+(?:a\s+)?daily|four\s+times\s+per\s+day)\b/i, multiplier: 4 },
  { pattern: /\b(tid|three\s+times\s+(?:a\s+)?daily|three\s+times\s+per\s+day)\b/i, multiplier: 3 },
  { pattern: /\b(bid|twice\s+(?:a\s+)?daily|two\s+times\s+(?:a\s+)?daily)\b/i, multiplier: 2 },
  { pattern: /\b(qd|once\s+(?:a\s+)?daily|once\s+per\s+day|daily)\b/i, multiplier: 1 },
];

const DRUG_NAMES: readonly string[] = [
  'metformin',
  'lisinopril',
  'warfarin',
  'atorvastatin',
  'metoprolol',
  'amiodarone',
  'simvastatin',
  'rosuvastatin',
];

// Match `<number>[ <unit>]/day` or `<number> <unit>` with an explicit
// frequency word elsewhere in the claim. Capture group 1 = number, 2 = unit.
const PER_DAY_RE = /(\d+(?:\.\d+)?)\s*(mg|mcg|g|units?)\s*\/\s*day\b/i;
const DOSE_UNIT_RE = /(\d+(?:\.\d+)?)\s*(mg|mcg|g|units?)\b/i;

/**
 * Best-effort parse of a clinical dose claim. Returns null when either the
 * drug or the dose cannot be extracted. Examples that parse:
 *
 *   - "Metformin 1000 mg PO BID"        → { drug: metformin, daily: 2000, unit: mg }
 *   - "lisinopril 10 mg/day"             → { drug: lisinopril, daily: 10, unit: mg }
 *   - "warfarin 5mg daily"               → { drug: warfarin, daily: 5, unit: mg }
 */
export function parseDrugDose(claim: string): ParsedDose | null {
  const lower = claim.toLowerCase();
  const drug = DRUG_NAMES.find((d) => lower.includes(d));
  if (drug === undefined) return null;

  // First check for an explicit per-day dose ("80 mg/day").
  const perDay = claim.match(PER_DAY_RE);
  if (perDay) {
    return {
      drug,
      dailyDoseValue: Number(perDay[1]),
      unit: perDay[2]!.toLowerCase(),
    };
  }

  // Otherwise look for a per-dose amount + frequency.
  const perDose = claim.match(DOSE_UNIT_RE);
  if (!perDose) return null;
  const doseValue = Number(perDose[1]);
  const unit = perDose[2]!.toLowerCase();

  let multiplier: number | undefined;
  for (const candidate of FREQUENCY_MULTIPLIERS) {
    if (candidate.pattern.test(claim)) {
      multiplier = candidate.multiplier;
      break;
    }
  }
  if (multiplier === undefined) return null;

  return { drug, dailyDoseValue: doseValue * multiplier, unit };
}

const RXNORM_BY_DRUG: Readonly<Record<string, string>> = {
  metformin: '860975',
  lisinopril: '314076',
  warfarin: '855288',
  atorvastatin: '617318',
  metoprolol: '866427',
  amiodarone: '5489',
  simvastatin: '36567',
  rosuvastatin: '301542',
};

function unitsCompatible(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export interface ClassCVerifyArgs {
  readonly citation: Citation;
  readonly knowledge: KnowledgeAssets;
  /** Optional re-fetch — Class C does not need the FHIR resource for max-dose,
   *  but re-fetching maintains the audit trail per PRD §6 S6 acceptance #8. */
  readonly fhir?: FhirClient;
  readonly userToken?: string;
}

export async function verifyClassC(args: ClassCVerifyArgs): Promise<ClaimVerification> {
  const { citation, knowledge, fhir, userToken } = args;

  // Audit-trail re-fetch (best-effort). A fetch failure is NOT a verification
  // failure for Class C — the rule applies regardless of whether OpenEMR
  // returned the resource. We just record it.
  let fetched: unknown;
  if (fhir && userToken !== undefined) {
    try {
      fetched = await fhir.fetchResource(citation.resourceType, citation.resourceId, userToken);
    } catch {
      fetched = null;
    }
  }

  const parsed = parseDrugDose(citation.claim);
  if (parsed === null) {
    return {
      citation,
      class: 'class-c-rule',
      pass: true,
      reason: 'parse_skipped',
      evidence: { fetched: fetched !== undefined },
    };
  }

  const rxnorm = RXNORM_BY_DRUG[parsed.drug];
  const spec: MaxDoseSpec | null = rxnorm !== undefined ? knowledge.maxDoseFor(rxnorm) : null;
  if (spec === null) {
    return {
      citation,
      class: 'class-c-rule',
      pass: true,
      reason: 'no_max_dose_spec',
      evidence: { drug: parsed.drug, parsed },
    };
  }

  const specUnit = spec.maxDailyDose.unit ?? '';
  if (!unitsCompatible(parsed.unit, specUnit)) {
    return {
      citation,
      class: 'class-c-rule',
      pass: true,
      reason: 'unit_mismatch_skipped',
      evidence: { drug: parsed.drug, parsed, spec },
    };
  }

  const pass = parsed.dailyDoseValue <= spec.maxDailyDose.value;
  return {
    citation,
    class: 'class-c-rule',
    pass,
    ...(pass ? {} : { reason: 'over_max_dose' }),
    evidence: {
      drug: parsed.drug,
      dose: { value: parsed.dailyDoseValue, unit: parsed.unit },
      max: { value: spec.maxDailyDose.value, unit: specUnit },
      source: spec.source,
    },
  };
}
