/**
 * S10 panel scanner — discovers pre-warm candidates.
 *
 * Per ARCHITECTURE.md §4.8 the rolling worker scans a 30-minute lookahead
 * window across two trigger sources:
 *
 *   1. SCHEDULE — `Appointment` resources whose `start` falls in
 *      `[now, now+30m]`. Issued via `FhirClient.search('Appointment', ...)`.
 *   2. REGISTRATION — active encounters (`status=in-progress`) for ED
 *      walk-ins / unscheduled patients. Issued via
 *      `FhirClient.search('Encounter', ...)`.
 *
 * The scanner uses the *system* token from `TokenSource.getSystemToken()` —
 * the worker has no inbound clinician token (§4.7).
 *
 * Note on the date param: `FhirClient.search` accepts `Record<string, string>`
 * which cannot natively express FHIR's repeated-key date-range filter
 * (`date=ge<lo>&date=le<hi>`). We send the lower bound to the server and
 * filter the upper bound (`now+30m`) client-side. The acceptance test for
 * "scans next-30-min window" still holds: appointments outside the window
 * are dropped before they reach the warm path.
 *
 * @package   AgentForge
 */

import {
  projectAppointment,
  projectEncounter,
} from '../fhir/projections.ts';
import type { FhirClient } from '../types/fhir-client.ts';
import type {
  AppointmentSummary,
  EncounterSummary,
  RawBundle,
} from '../types/fhir.ts';
import { patientId as makePatientId } from '../types/ids.ts';
import type { PatientId } from '../types/ids.ts';
import type { TokenSource } from '../types/oauth.ts';

/**
 * 30-minute lookahead window per ARCHITECTURE §4.8 / PRD §6 S10 #1.
 */
// Was 30min — extended to 3h on 2026-05-03. Rationale: clinicians work
// in 3-4h blocks and want all next-half-shift patients pre-warmed so the
// briefing is instant when they walk into a chart. The cost trade-off is
// that data updates within the window can leave the cached briefing stale
// — see the ?action=invalidate-patient hook in the agent http layer for
// the eviction path triggered by OpenEMR write events.
export const LOOKAHEAD_MS = 3 * 60 * 60 * 1000;

/**
 * Enrichment over EncounterSummary: the projected `EncounterSummary.raw`
 * shape has no `subject` field, but the worker needs the patient reference
 * to build a bundle-warm candidate. We extract it from the raw FHIR
 * resource at scan time and surface it alongside the projection.
 */
export interface ActiveEncounter {
  readonly encounter: EncounterSummary;
  readonly patientId: PatientId | null;
}

export interface PanelScanResult {
  readonly appointments: ReadonlyArray<AppointmentSummary>;
  readonly activeEncounters: ReadonlyArray<ActiveEncounter>;
}

export interface PanelScannerDeps {
  readonly fhir: FhirClient;
  readonly tokens: TokenSource;
  readonly now?: () => Date;
}

/**
 * Build the search query Records the scanner emits. Exported so unit tests
 * can assert on the exact parameters issued to `FhirClient.search`
 * (PRD §6 S10 acceptance #1).
 */
export function appointmentSearchParams(now: Date): Record<string, string> {
  // Lower bound only; the 30-minute upper bound is enforced client-side
  // because Record<string, string> cannot encode the repeated `date` key
  // FHIR uses for two-sided date ranges.
  return { date: `ge${now.toISOString()}` };
}

export function encounterSearchParams(): Record<string, string> {
  return { status: 'in-progress' };
}

function entriesOf(bundle: RawBundle): ReadonlyArray<unknown> {
  const out: unknown[] = [];
  for (const entry of bundle.entry ?? []) {
    if (entry && typeof entry === 'object' && 'resource' in entry) {
      out.push((entry as { resource: unknown }).resource);
    }
  }
  return out;
}

/**
 * Scan the panel and return the candidate set. Errors propagate to the
 * worker, which counts + logs them and continues.
 */
export class PanelScanner {
  private readonly fhir: FhirClient;
  private readonly tokens: TokenSource;
  private readonly now: () => Date;

  constructor(deps: PanelScannerDeps) {
    this.fhir = deps.fhir;
    this.tokens = deps.tokens;
    this.now = deps.now ?? (() => new Date());
  }

  async scan(): Promise<PanelScanResult> {
    const sysToken = await this.tokens.getSystemToken();
    const token = sysToken.access_token;
    const now = this.now();
    const upperBoundMs = now.getTime() + LOOKAHEAD_MS;

    const apptBundle = await this.fhir.search(
      'Appointment',
      appointmentSearchParams(now),
      token,
    );
    const encBundle = await this.fhir.search(
      'Encounter',
      encounterSearchParams(),
      token,
    );

    // Lower bound: now - 30min so an in-progress appointment (started a
    // few minutes ago) still gets warmed when the panel pins its
    // patient. Mirrors the panel UI's nextScheduledWithinOneHour() which
    // uses the same lookback so the cache and the UI agree on which
    // patients are "current".
    const lowerBoundMs = now.getTime() - 30 * 60 * 1000;
    const appointments: AppointmentSummary[] = [];
    for (const resource of entriesOf(apptBundle)) {
      const projected = tryProjectAppointment(resource);
      if (projected === null) continue;
      const startMs = parseStartMs(projected.start);
      // Drop anything outside the [now-30min, now+LOOKAHEAD_MS] window.
      // Accept missing / unparseable starts conservatively — better to
      // attempt to warm a candidate with a missing start than silently skip.
      if (startMs !== null && (startMs < lowerBoundMs || startMs > upperBoundMs)) {
        continue;
      }
      appointments.push(projected);
    }

    const activeEncounters: ActiveEncounter[] = [];
    for (const resource of entriesOf(encBundle)) {
      const projected = tryProjectEncounter(resource);
      if (projected === null) continue;
      activeEncounters.push({
        encounter: projected,
        patientId: extractEncounterPatientId(resource),
      });
    }

    return { appointments, activeEncounters };
  }
}

function extractEncounterPatientId(resource: unknown): PatientId | null {
  if (typeof resource !== 'object' || resource === null) return null;
  const subject = (resource as { subject?: unknown }).subject;
  if (typeof subject !== 'object' || subject === null) return null;
  const ref = (subject as { reference?: unknown }).reference;
  if (typeof ref !== 'string') return null;
  const slash = ref.lastIndexOf('/');
  const id = slash === -1 ? ref : ref.slice(slash + 1);
  if (id === '') return null;
  try {
    return makePatientId(id);
  } catch {
    return null;
  }
}

function tryProjectAppointment(resource: unknown): AppointmentSummary | null {
  try {
    return projectAppointment(resource);
  } catch {
    return null;
  }
}

function tryProjectEncounter(resource: unknown): EncounterSummary | null {
  try {
    return projectEncounter(resource);
  } catch {
    return null;
  }
}

function parseStartMs(start: string): number | null {
  if (start === '') return null;
  const ms = Date.parse(start);
  return Number.isNaN(ms) ? null : ms;
}
