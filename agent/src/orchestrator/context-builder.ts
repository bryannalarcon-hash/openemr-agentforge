/**
 * Summary-card builder. Turns a `PatientBundle` into the ~1–3K-token
 * thin summary card injected into every system prompt per
 * ARCHITECTURE.md §4.3:
 *
 *   - Demographics + identifiers
 *   - Active problem list (names + dates only)
 *   - Active medications (names + doses + dates)
 *   - Allergies
 *   - Most recent vitals
 *   - Last 3 encounter dates + types
 *
 * Output is a small Markdown-ish text block. Keep it tight — every byte
 * here ships in every LLM round.
 *
 * @package   AgentForge
 */

import type { PatientBundle } from '../types/bundle.ts';
import type {
  ConditionSummary,
  EncounterSummary,
  MedicationSummary,
  ObservationSummary,
} from '../types/fhir.ts';

export interface SummaryCardOptions {
  /** How many recent encounters to include. Defaults to 3 per §4.3. */
  readonly maxEncounters?: number;
  /**
   * How many recent vitals to include per code. Defaults to 1 (most
   * recent) — the §4.3 wording is "most recent vitals," not history.
   */
  readonly vitalsPerCode?: number;
}

const DEFAULT_OPTIONS: Required<SummaryCardOptions> = {
  maxEncounters: 3,
  vitalsPerCode: 1,
};

function age(dob: string): string {
  if (!dob) return 'unknown age';
  const birth = new Date(dob);
  if (Number.isNaN(birth.getTime())) return 'unknown age';
  const now = new Date();
  let years = now.getFullYear() - birth.getFullYear();
  const monthDiff = now.getMonth() - birth.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && now.getDate() < birth.getDate())) {
    years -= 1;
  }
  return `${years}y`;
}

function fmtDate(iso: string | undefined): string {
  if (!iso) return 'unknown date';
  // Trim ISO-8601 to YYYY-MM-DD when the time portion is unimportant.
  const idx = iso.indexOf('T');
  return idx === -1 ? iso : iso.slice(0, idx);
}

// Each *cite-able* summary line ends with `[cite: <ResourceType>/<id>]` so the
// supervisor LLM can fold the right resource into a verifiable citation
// directly from the card, without a round-trip to a get_* tool. Without
// this hint the LLM has no way to discover real FHIR ids — the bare
// "active problems" list shows displays only — so it cited the Patient
// resource for everything (or invented ids), and Class-B's judge LLM
// rejected every claim ("this Patient resource doesn't carry A1c data")
// → all chips rendered as `<unverified>`.

function activeProblemsLine(c: ConditionSummary): string {
  const onset = c.onsetDate ? ` (since ${fmtDate(c.onsetDate)})` : '';
  return `- ${c.display || c.code.code || c.id}${onset} [cite: Condition/${c.id}]`;
}

function activeMedicationLine(m: MedicationSummary): string {
  const dose = m.dosage?.text ? ` — ${m.dosage.text}` : '';
  const authored = m.authoredOn ? ` [authored ${fmtDate(m.authoredOn)}]` : '';
  return `- ${m.display || m.code.code || m.id}${dose}${authored} [cite: MedicationRequest/${m.id}]`;
}

function vitalLine(o: ObservationSummary): string {
  const v = o.value.quantity
    ? `${o.value.quantity.value}${o.value.quantity.unit ? ` ${o.value.quantity.unit}` : ''}`
    : (o.value.string ?? '—');
  return `- ${o.display || o.code.code}: ${v} (${fmtDate(o.date)}) [cite: Observation/${o.id}]`;
}

function encounterLine(e: EncounterSummary): string {
  const provider = e.providerName ? ` — ${e.providerName}` : '';
  return `- ${fmtDate(e.date)} (${e.type})${provider}`;
}

/** Most-recent-first sort by `date` (or `authoredOn` for meds). */
function byDateDesc<T>(arr: ReadonlyArray<T>, key: (item: T) => string | undefined): T[] {
  return [...arr].sort((a, b) => (key(b) ?? '').localeCompare(key(a) ?? ''));
}

/** Pick the most-recent observation per code (LOINC or fallback to display). */
function mostRecentVitalsByCode(
  observations: ReadonlyArray<ObservationSummary>,
  perCode: number,
): ObservationSummary[] {
  const vitals = observations.filter((o) => o.category === 'vital-signs');
  const grouped = new Map<string, ObservationSummary[]>();
  for (const v of vitals) {
    const key = v.code.code || v.display;
    const arr = grouped.get(key) ?? [];
    arr.push(v);
    grouped.set(key, arr);
  }
  const out: ObservationSummary[] = [];
  for (const arr of grouped.values()) {
    const sorted = byDateDesc(arr, (v) => v.date).slice(0, perCode);
    out.push(...sorted);
  }
  return byDateDesc(out, (v) => v.date);
}

export function buildSummaryCard(
  bundle: PatientBundle,
  options: SummaryCardOptions = {},
): string {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const p = bundle.patient;
  const fullName = `${p.name.given.join(' ')} ${p.name.family}`.trim() || 'Unknown';

  const lines: string[] = [];
  lines.push(`Patient: ${fullName} (MRN ${p.mrn || 'unknown'}) [cite: Patient/${p.id}]`);
  lines.push(`Demographics: ${age(p.dob)}, ${p.sex}, DOB ${p.dob || 'unknown'}`);

  const activeProblems = bundle.conditions.filter((c) => c.clinicalStatus === 'active');
  lines.push('');
  lines.push(`Active problems (${activeProblems.length}):`);
  if (activeProblems.length === 0) {
    lines.push('- (none recorded)');
  } else {
    for (const c of activeProblems) lines.push(activeProblemsLine(c));
  }

  const activeMeds = bundle.medications.filter((m) => m.status === 'active');
  lines.push('');
  lines.push(`Active medications (${activeMeds.length}):`);
  if (activeMeds.length === 0) {
    lines.push('- (none recorded)');
  } else {
    for (const m of activeMeds) lines.push(activeMedicationLine(m));
  }

  lines.push('');
  lines.push(`Allergies (${bundle.allergies.length}):`);
  if (bundle.allergies.length === 0) {
    lines.push('- NKDA / none recorded');
  } else {
    for (const a of bundle.allergies) {
      const reaction = a.reaction ? ` — ${a.reaction}` : '';
      lines.push(`- ${a.display || a.substance.code || a.id}${reaction} [cite: AllergyIntolerance/${a.id}]`);
    }
  }

  const vitals = mostRecentVitalsByCode(bundle.observations, opts.vitalsPerCode);
  lines.push('');
  lines.push(`Most recent vitals (${vitals.length}):`);
  if (vitals.length === 0) {
    lines.push('- (none recorded)');
  } else {
    for (const v of vitals) lines.push(vitalLine(v));
  }

  const encs = byDateDesc(bundle.encounters, (e) => e.date).slice(0, opts.maxEncounters);
  lines.push('');
  lines.push(`Recent encounters (${encs.length} of ${bundle.encounters.length}):`);
  if (encs.length === 0) {
    lines.push('- (no encounters on file)');
  } else {
    for (const e of encs) lines.push(encounterLine(e));
  }

  lines.push('');
  lines.push(`Bundle source: site=${bundle.meta.site}, fetched=${bundle.meta.fetchedAt}`);
  return lines.join('\n');
}
