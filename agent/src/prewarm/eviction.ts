/**
 * S10 eviction sweep — clears Layer-2 (briefing) entries on terminal
 * appointment status transitions and at end-of-shift.
 *
 * Per ARCHITECTURE.md §4.8 / PRD §6 S10 #6 Layer-2 entries are explicitly
 * evicted on appointment status `>` (Checked out → projected as
 * `'fulfilled'`) or `?` (No show → projected as `'noshow'`). The 30-second
 * tick + this sweep guarantee the 60-second eviction SLA.
 *
 * End-of-shift sweep (PRD §6 S10 #7): given the active panel of
 * (clinician, patient, appointment) tuples currently expected to be in
 * cache, drop any tracked entry not in that set.
 *
 * @package   AgentForge
 */

import type { SummaryCache } from '../types/cache.ts';
import type {
  AppointmentId,
  PatientId,
  SiteId,
  UserId,
} from '../types/ids.ts';
import { summaryCacheKey } from '../cache/summary-cache.ts';
import type { AppointmentSummary } from '../types/fhir.ts';

/**
 * Appointment statuses that mean "the visit is over" — Checked out and
 * No show. Projected from OpenEMR's `pc_apptstatus` codes `>` and `?`
 * respectively (see ARCHITECTURE §4.8 + projections.ts).
 */
export const TERMINAL_APPOINTMENT_STATUSES: ReadonlySet<AppointmentSummary['status']> =
  new Set<AppointmentSummary['status']>(['fulfilled', 'noshow']);

export function isTerminalAppointment(status: AppointmentSummary['status']): boolean {
  return TERMINAL_APPOINTMENT_STATUSES.has(status);
}

export interface SummaryCacheKeyParts {
  readonly site: SiteId;
  readonly userId: UserId;
  readonly patientId: PatientId;
  readonly appointmentId: AppointmentId;
}

export interface EvictForAppointmentArgs {
  readonly site: SiteId;
  /** Clinician this briefing was rendered for. */
  readonly userId: UserId;
  readonly appointment: AppointmentSummary;
}

/**
 * Drop the Layer-2 entry for a single appointment iff the appointment's
 * status is terminal. Returns the canonical key cleared, or `null` if
 * the status was not terminal (no-op).
 */
export async function evictForAppointment(
  cache: SummaryCache,
  args: EvictForAppointmentArgs,
): Promise<string | null> {
  if (!isTerminalAppointment(args.appointment.status)) {
    return null;
  }
  await cache.invalidate(args.site, args.userId, args.appointment.patientId, args.appointment.id);
  return summaryCacheKey(args.site, args.userId, args.appointment.patientId, args.appointment.id);
}

export interface EndOfShiftSweepArgs {
  /**
   * (clinician, patient, appointment) tuples that *should* remain cached.
   * Anything tracked outside this set is invalidated.
   */
  readonly activePanel: ReadonlyArray<SummaryCacheKeyParts>;
  /**
   * Tuples currently held in Layer-2 cache. The worker tracks these as it
   * issues briefing warm calls so the sweep can be done without scanning
   * Redis (Redis SCAN at scale is the wrong tool for a 30s tick).
   */
  readonly tracked: ReadonlyArray<SummaryCacheKeyParts>;
}

export interface EndOfShiftSweepResult {
  /** Canonical keys evicted this sweep. */
  readonly evicted: ReadonlyArray<string>;
}

/**
 * Clear any tracked Layer-2 entry that no longer maps to an active panel
 * member. Used to drop briefings for clinicians who have logged out /
 * appointments that have left the panel.
 */
export async function endOfShiftSweep(
  cache: SummaryCache,
  args: EndOfShiftSweepArgs,
): Promise<EndOfShiftSweepResult> {
  const activeKeys = new Set<string>();
  for (const p of args.activePanel) {
    activeKeys.add(summaryCacheKey(p.site, p.userId, p.patientId, p.appointmentId));
  }

  const evicted: string[] = [];
  for (const t of args.tracked) {
    const key = summaryCacheKey(t.site, t.userId, t.patientId, t.appointmentId);
    if (activeKeys.has(key)) continue;
    await cache.invalidate(t.site, t.userId, t.patientId, t.appointmentId);
    evicted.push(key);
  }

  return { evicted };
}
