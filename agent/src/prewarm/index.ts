/**
 * Public barrel for the S10 Pre-warm Worker subsystem. Per PRD §6 S10, the
 * worker drives the §4.8 rolling 30-second tick: scan upcoming
 * appointments + active encounters, batch-warm Layer-1 bundles via S3 + S4,
 * batch-warm Layer-2 briefings via S9, and evict Layer-2 entries on
 * appointment status transitions (`fulfilled` / `noshow`) and at
 * end-of-shift.
 *
 * `buildPrewarmWorker` is the production wire-up; tests construct
 * `DefaultPrewarmWorker` directly to inject lookalike doubles.
 *
 * @package   AgentForge
 */

import {
  DefaultPrewarmWorker,
  type PrewarmWorker,
  type PrewarmWorkerDeps,
} from './worker.ts';

export {
  PanelScanner,
  type PanelScanResult,
  type ActiveEncounter,
  appointmentSearchParams,
  encounterSearchParams,
  LOOKAHEAD_MS,
} from './panel-scanner.ts';

export {
  BATCH_SIZE,
  runBatch,
  type BatchOutcome,
  type RunBatchResult,
} from './batcher.ts';

export {
  evictForAppointment,
  endOfShiftSweep,
  isTerminalAppointment,
  TERMINAL_APPOINTMENT_STATUSES,
  type SummaryCacheKeyParts,
  type EvictForAppointmentArgs,
  type EndOfShiftSweepArgs,
  type EndOfShiftSweepResult,
} from './eviction.ts';

export {
  DefaultPrewarmWorker,
  DEFAULT_TICK_INTERVAL_MS,
  DEFAULT_BRIEFING_TTL_SECONDS,
  userIdForPractitioner,
  type PrewarmWorker,
  type PrewarmWorkerDeps,
  type PrewarmLogger,
  type PrewarmScheduler,
  type BundleProjector,
  type TickResult,
} from './worker.ts';

/**
 * Production factory: wires the supplied dependencies into a
 * `DefaultPrewarmWorker`. Equivalent to `new DefaultPrewarmWorker(deps)`
 * — the factory exists so the boot wiring imports a stable name and so
 * future construction-time policies (e.g. metrics decorators) can be
 * inserted without touching call sites.
 */
export function buildPrewarmWorker(deps: PrewarmWorkerDeps): PrewarmWorker {
  return new DefaultPrewarmWorker(deps);
}
