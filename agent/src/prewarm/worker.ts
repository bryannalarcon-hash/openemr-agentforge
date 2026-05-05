/**
 * S10 PrewarmWorker — the §4.8 rolling 30-second tick.
 *
 * Responsibilities (PRD §6 S10 acceptance):
 *  1. Discover candidates via PanelScanner (Appointment 30-min window +
 *     active Encounters).
 *  2. Skip candidates already present in Layer-1 (`BundleCache.get`).
 *  3. Cap concurrent warms at `BATCH_SIZE` (5) — over-budget items wait
 *     for the next tick (`runBatch.deferred` is dropped and re-discovered
 *     on the next scan).
 *  4. Bundle warm uses the system token; briefing warm calls
 *     `Orchestrator.briefing` with `userId = practitionerId` so the L2
 *     key shape matches what the foreground path will read on chart open.
 *  5. Per-candidate failures are caught, counted, and logged but never
 *     abort the tick.
 *  6. Eviction: appointments with terminal status (`'fulfilled'` or
 *     `'noshow'`) trigger `SummaryCache.invalidate` for the matching key
 *     within one tick (≤30s after status change → ≤60s SLA met).
 *  7. End-of-shift sweep clears tracked Layer-2 entries that are no
 *     longer in the active panel.
 *  8. Idempotent: relies on `BundleCache.getOrLoad` (S4 single-flight)
 *     for de-duplication of concurrent fetches against the same key.
 *     `tick()` itself is gated by an `inFlight` flag — a second
 *     overlapping call collapses onto the running tick rather than
 *     re-issuing scans.
 *
 * @package   AgentForge
 */

import { DEFAULT_BUNDLE_TTL_SECONDS, RedisBundleCache } from '../cache/bundle-cache.ts';
import type { PatientBundle } from '../types/bundle.ts';
import type { BundleCache, SummaryCache } from '../types/cache.ts';
import type { FhirClient } from '../types/fhir-client.ts';
import type {
  AppointmentSummary,
  RawBundle,
} from '../types/fhir.ts';
import { userId as makeUserId } from '../types/ids.ts';
import type {
  PatientId,
  PractitionerId,
  SiteId,
  UserId,
} from '../types/ids.ts';
import type { TokenSource } from '../types/oauth.ts';
import type { LlmTracer } from '../types/observability.ts';
import type { Orchestrator } from '../types/orchestrator.ts';

import {
  PanelScanner,
  type PanelScanResult,
} from './panel-scanner.ts';
import { BATCH_SIZE, runBatch } from './batcher.ts';
import {
  endOfShiftSweep,
  evictForAppointment,
  isTerminalAppointment,
  type SummaryCacheKeyParts,
} from './eviction.ts';

/** Default cadence — every 60 seconds. Was 30s, reduced 2026-05-02 to halve
 * Langfuse trace volume (prewarms were 99% of all traces). */
export const DEFAULT_TICK_INTERVAL_MS = 60 * 1000;
/** Default Layer-2 TTL applied to briefings warmed by the worker. */
export const DEFAULT_BRIEFING_TTL_SECONDS = 60 * 60;

export interface TickResult {
  readonly candidatesFound: number;
  readonly bundlesWarmed: number;
  readonly briefingsWarmed: number;
  readonly errors: number;
  readonly durationMs: number;
}

export interface PrewarmWorker {
  start(): Promise<void>;
  stop(): Promise<void>;
  tick(): Promise<TickResult>;
}

export interface PrewarmLogger {
  info(payload: Record<string, unknown>): void;
  warn(payload: Record<string, unknown>): void;
  error(payload: Record<string, unknown>): void;
  /** Optional — when omitted, debug breadcrumbs are dropped silently. */
  debug?(payload: Record<string, unknown>): void;
}

/** PSR-3-style no-op logger; injectable for tests. */
const NOOP_LOGGER: PrewarmLogger = {
  info(): void {},
  warn(): void {},
  error(): void {},
};

/** Projection from raw FHIR Bundle to typed PatientBundle (matches S3). */
export type BundleProjector = (raw: RawBundle, site: SiteId) => PatientBundle;

/** Clock abstraction so `setInterval` is injectable for tests. */
export interface PrewarmScheduler {
  setInterval(handler: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

const DEFAULT_SCHEDULER: PrewarmScheduler = {
  setInterval(handler, ms): unknown {
    // Node's setInterval returns Timeout; widen to unknown for the contract.
    return setInterval(handler, ms);
  },
  clearInterval(handle): void {
    if (handle === null || handle === undefined) return;
    clearInterval(handle as ReturnType<typeof setInterval>);
  },
};

export interface PrewarmWorkerDeps {
  readonly fhir: FhirClient;
  readonly tokens: TokenSource;
  readonly bundleCache: BundleCache;
  readonly summaryCache: SummaryCache;
  readonly orchestrator: Orchestrator;
  readonly tracer: LlmTracer;
  readonly site: SiteId;
  readonly projector: BundleProjector;
  /** Override the 30-minute scan clock; defaults to `() => new Date()`. */
  readonly now?: () => Date;
  readonly tickIntervalMs?: number;
  readonly bundleTtlSeconds?: number;
  readonly briefingTtlSeconds?: number;
  readonly logger?: PrewarmLogger;
  readonly scheduler?: PrewarmScheduler;
}

interface CandidateBundleWarm {
  readonly kind: 'bundle';
  readonly patientId: PatientId;
}

interface CandidateBriefingWarm {
  readonly kind: 'briefing';
  readonly appointment: AppointmentSummary;
  readonly userId: UserId;
}

type Candidate = CandidateBundleWarm | CandidateBriefingWarm;

/**
 * Per ARCHITECTURE §4.9 the briefing key shape includes `userId` because
 * the rendered prose is specialty-framed for one clinician. In the
 * pre-warm path we have no inbound clinician token, so the practitioner
 * assigned to the appointment doubles as the cache scope. Centralised
 * here so unit tests can pin the convention.
 */
export function userIdForPractitioner(practitionerId: PractitionerId): UserId {
  return makeUserId(practitionerId);
}

export class DefaultPrewarmWorker implements PrewarmWorker {
  private readonly fhir: FhirClient;
  private readonly tokens: TokenSource;
  private readonly bundleCache: BundleCache;
  private readonly summaryCache: SummaryCache;
  private readonly orchestrator: Orchestrator;
  private readonly tracer: LlmTracer;
  private readonly site: SiteId;
  private readonly projector: BundleProjector;
  private readonly now: () => Date;
  private readonly tickIntervalMs: number;
  private readonly bundleTtlSeconds: number;
  private readonly briefingTtlSeconds: number;
  private readonly logger: PrewarmLogger;
  private readonly scheduler: PrewarmScheduler;
  private readonly scanner: PanelScanner;
  /** All Layer-2 entries this worker has warmed (for end-of-shift sweep). */
  private readonly trackedBriefings = new Map<string, SummaryCacheKeyParts>();
  private intervalHandle: unknown = null;
  /**
   * In-flight tick promise — guards against an overlapping start() + manual
   * tick() racing the same scan. Per PRD §6 S10 #8 idempotency: the
   * underlying single-flight in S4 already handles fetch de-dup; this
   * additional gate keeps the *scan* + *eviction* bookkeeping coherent.
   */
  private inFlightTick: Promise<TickResult> | null = null;

  constructor(deps: PrewarmWorkerDeps) {
    this.fhir = deps.fhir;
    this.tokens = deps.tokens;
    this.bundleCache = deps.bundleCache;
    this.summaryCache = deps.summaryCache;
    this.orchestrator = deps.orchestrator;
    this.tracer = deps.tracer;
    this.site = deps.site;
    this.projector = deps.projector;
    this.now = deps.now ?? (() => new Date());
    this.tickIntervalMs = deps.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.bundleTtlSeconds = deps.bundleTtlSeconds ?? DEFAULT_BUNDLE_TTL_SECONDS;
    this.briefingTtlSeconds = deps.briefingTtlSeconds ?? DEFAULT_BRIEFING_TTL_SECONDS;
    this.logger = deps.logger ?? NOOP_LOGGER;
    this.scheduler = deps.scheduler ?? DEFAULT_SCHEDULER;
    this.scanner = new PanelScanner({
      fhir: this.fhir,
      tokens: this.tokens,
      now: this.now,
    });
  }

  async start(): Promise<void> {
    if (this.intervalHandle !== null) return;
    this.intervalHandle = this.scheduler.setInterval(() => {
      void this.tick().catch((err) => {
        this.logger.error({ event: 'prewarm.tick.unhandled', err: errorMessage(err) });
      });
    }, this.tickIntervalMs);
  }

  async stop(): Promise<void> {
    if (this.intervalHandle !== null) {
      this.scheduler.clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    // Drain any in-flight tick so callers see consistent state.
    if (this.inFlightTick !== null) {
      await this.inFlightTick.catch(() => undefined);
    }
  }

  async tick(): Promise<TickResult> {
    if (this.inFlightTick !== null) {
      return this.inFlightTick;
    }
    // Pre-flight scan + classify happens OUTSIDE the Langfuse trace so we
    // can skip the trace entirely on idle ticks (every appointment already
    // cached, no terminal-status evictions). This used to emit a fresh
    // `prewarm.tick` trace + an info log on every cycle even when no
    // patient was placed into cache, drowning real activity in the dash.
    const promise = this.tickWithConditionalTrace()
      .finally(() => {
        this.inFlightTick = null;
      });
    this.inFlightTick = promise;
    return promise;
  }

  private async tickWithConditionalTrace(): Promise<TickResult> {
    const started = Date.now();

    let scan: PanelScanResult;
    try {
      scan = await this.scanner.scan();
    } catch (err) {
      this.logger.error({ event: 'prewarm.scan.failed', err: errorMessage(err) });
      return {
        candidatesFound: 0,
        bundlesWarmed: 0,
        briefingsWarmed: 0,
        errors: 1,
        durationMs: Date.now() - started,
      };
    }

    const evictableAppointments = scan.appointments.filter((a) =>
      isTerminalAppointment(a.status),
    );
    const bundleCandidates = await this.collectBundleCandidates(scan);
    const briefingCandidates = await this.collectBriefingCandidates(scan);
    const totalWork =
      evictableAppointments.length +
      bundleCandidates.length +
      briefingCandidates.length;

    if (totalWork === 0) {
      // Nothing to evict, no cache misses — skip both the trace upload
      // and the info log. Still run the end-of-shift sweep silently so
      // tracked briefings whose appointments rolled off the panel get
      // dropped from the in-memory tracking set (sweep does no LLM/FHIR
      // work, just Redis DELs).
      await this.endOfShiftSweepSilent(scan);
      this.logger.debug?.({
        event: 'prewarm.tick.idle',
        apptsScanned: scan.appointments.length,
        encsScanned: scan.activeEncounters.length,
        durationMs: Date.now() - started,
      });
      return {
        candidatesFound: 0,
        bundlesWarmed: 0,
        briefingsWarmed: 0,
        errors: 0,
        durationMs: Date.now() - started,
      };
    }

    return this.tracer.trace('prewarm.tick', () =>
      this.runWork(scan, evictableAppointments, bundleCandidates, briefingCandidates, started),
    );
  }

  /** Run the trackedBriefings sweep without logging — used on idle ticks. */
  private async endOfShiftSweepSilent(scan: PanelScanResult): Promise<void> {
    const activePanel: SummaryCacheKeyParts[] = scan.appointments
      .filter((a) => !isTerminalAppointment(a.status))
      .map((a) => ({
        site: this.site,
        userId: userIdForPractitioner(a.practitionerId),
        patientId: a.patientId,
        appointmentId: a.id,
      }));
    const tracked = Array.from(this.trackedBriefings.values());
    if (tracked.length === 0) return;
    const sweep = await endOfShiftSweep(this.summaryCache, { activePanel, tracked });
    for (const key of sweep.evicted) {
      this.trackedBriefings.delete(key);
    }
  }

  private async runWork(
    scan: PanelScanResult,
    evictableAppointments: AppointmentSummary[],
    bundleCandidates: PatientId[],
    briefingCandidates: AppointmentSummary[],
    started: number,
  ): Promise<TickResult> {
    let bundlesWarmed = 0;
    let briefingsWarmed = 0;
    let errors = 0;

    // Eviction first — appointments with terminal status are dropped from
    // the candidate set AND have their Layer-2 entries cleared.
    for (const appointment of evictableAppointments) {
      const uid = userIdForPractitioner(appointment.practitionerId);
      try {
        const cleared = await evictForAppointment(this.summaryCache, {
          site: this.site,
          userId: uid,
          appointment,
        });
        if (cleared !== null) {
          this.trackedBriefings.delete(cleared);
        }
      } catch (err) {
        errors += 1;
        this.logger.warn({
          event: 'prewarm.evict.failed',
          appointmentId: appointment.id,
          err: errorMessage(err),
        });
      }
    }

    const candidates: Candidate[] = [
      ...bundleCandidates.map<Candidate>((patientId) => ({ kind: 'bundle', patientId })),
      ...briefingCandidates.map<Candidate>((appt) => ({
        kind: 'briefing',
        appointment: appt,
        userId: userIdForPractitioner(appt.practitionerId),
      })),
    ];
    const candidatesFound = candidates.length;

    if (candidates.length > 0) {
      const sysToken = await this.tokens.getSystemToken();
      const result = await runBatch<Candidate, void>(candidates, BATCH_SIZE, async (c) => {
        if (c.kind === 'bundle') {
          await this.warmBundle(c.patientId, sysToken.access_token);
          bundlesWarmed += 1;
          return;
        }
        await this.warmBriefing(c.appointment, c.userId, sysToken.access_token);
        briefingsWarmed += 1;
      });

      for (const outcome of result.processed) {
        if (outcome.status === 'rejected') {
          errors += 1;
          this.logger.warn({
            event: 'prewarm.warm.failed',
            kind: outcome.item.kind,
            err: errorMessage(outcome.reason),
          });
        }
      }

      if (result.deferred.length > 0) {
        this.logger.warn({
          event: 'prewarm.batch.deferred',
          deferred: result.deferred.length,
          batchSize: BATCH_SIZE,
        });
      }
    }
    void candidatesFound;
    return this.completeTick(scan, started, candidatesFound, bundlesWarmed, briefingsWarmed, errors);
  }

  private async completeTick(
    scan: PanelScanResult,
    started: number,
    candidatesFound: number,
    bundlesWarmed: number,
    briefingsWarmed: number,
    errors: number,
  ): Promise<TickResult> {

    // End-of-shift sweep: drop tracked briefings no longer in the panel.
    const activePanel: SummaryCacheKeyParts[] = scan.appointments
      .filter((a) => !isTerminalAppointment(a.status))
      .map((a) => ({
        site: this.site,
        userId: userIdForPractitioner(a.practitionerId),
        patientId: a.patientId,
        appointmentId: a.id,
      }));
    const tracked = Array.from(this.trackedBriefings.values());
    if (tracked.length > 0) {
      const sweep = await endOfShiftSweep(this.summaryCache, { activePanel, tracked });
      for (const key of sweep.evicted) {
        this.trackedBriefings.delete(key);
      }
    }

    // One INFO log per tick so prewarm activity is visible in the agent
    // log without needing the Langfuse UI. Useful for diagnosing "why
    // is Redis empty?" — if the candidate counts are 0, the FHIR
    // appointment scan returned nothing.
    this.logger.info({
      event: 'prewarm.tick.done',
      candidatesFound,
      bundlesWarmed,
      briefingsWarmed,
      errors,
      durationMs: Date.now() - started,
      apptsScanned: scan.appointments.length,
      encsScanned: scan.activeEncounters.length,
    });
    return {
      candidatesFound,
      bundlesWarmed,
      briefingsWarmed,
      errors,
      durationMs: Date.now() - started,
    };
  }

  private async collectBundleCandidates(
    scan: PanelScanResult,
  ): Promise<PatientId[]> {
    const seen = new Set<PatientId>();
    const out: PatientId[] = [];

    const considerPatient = async (pid: PatientId): Promise<void> => {
      if (seen.has(pid)) return;
      seen.add(pid);
      const cached = await this.bundleCache.get(this.site, pid);
      if (cached) return;
      out.push(pid);
    };

    for (const appt of scan.appointments) {
      if (isTerminalAppointment(appt.status)) continue;
      await considerPatient(appt.patientId);
    }
    for (const enc of scan.activeEncounters) {
      if (enc.patientId !== null) {
        await considerPatient(enc.patientId);
      }
    }
    return out;
  }

  private async collectBriefingCandidates(
    scan: PanelScanResult,
  ): Promise<AppointmentSummary[]> {
    const open = scan.appointments.filter((a) => !isTerminalAppointment(a.status));
    // Filter out appointments whose Layer-2 briefing is already cached.
    // Without this, every tick reports `briefingsWarmed === N` for the same
    // N appointments — warmBriefing's early return is silent, so the
    // counters and the corresponding Langfuse trace look like real work
    // when nothing was actually written.
    const out: AppointmentSummary[] = [];
    for (const appt of open) {
      const userId = userIdForPractitioner(appt.practitionerId);
      const cached = await this.summaryCache.get(
        this.site,
        userId,
        appt.patientId,
        appt.id,
      );
      if (cached === null) out.push(appt);
    }
    return out;
  }

  private async warmBundle(patientId: PatientId, token: string): Promise<void> {
    // Use single-flight when available (S4 RedisBundleCache); otherwise
    // fall back to the canonical get-fetch-set pattern. Either way, two
    // ticks against the same key collapse to one underlying FHIR fetch
    // (PRD §6 S10 #8).
    if (this.bundleCache instanceof RedisBundleCache) {
      await this.bundleCache.getOrLoad(
        this.site,
        patientId,
        async () => {
          const raw = await this.fhir.fetchSummaryBundle(patientId, token);
          return this.projector(raw, this.site);
        },
        this.bundleTtlSeconds,
      );
      return;
    }
    const cached = await this.bundleCache.get(this.site, patientId);
    if (cached) return;
    const raw = await this.fhir.fetchSummaryBundle(patientId, token);
    const bundle = this.projector(raw, this.site);
    await this.bundleCache.set(this.site, patientId, bundle, this.bundleTtlSeconds);
  }

  private async warmBriefing(
    appointment: AppointmentSummary,
    userId: UserId,
    token: string,
  ): Promise<void> {
    const existing = await this.summaryCache.get(
      this.site,
      userId,
      appointment.patientId,
      appointment.id,
    );
    if (existing !== null) return;

    const answer = await this.orchestrator.briefing({
      userId,
      patientId: appointment.patientId,
      siteId: this.site,
      appointmentId: appointment.id,
      userToken: token,
    });
    await this.summaryCache.set(
      this.site,
      userId,
      appointment.patientId,
      appointment.id,
      answer.answer,
      this.briefingTtlSeconds,
    );
    this.trackedBriefings.set(
      summaryKey(this.site, userId, appointment.patientId, appointment.id),
      {
        site: this.site,
        userId,
        patientId: appointment.patientId,
        appointmentId: appointment.id,
      },
    );
  }
}

function summaryKey(
  site: SiteId,
  userId: UserId,
  patientId: PatientId,
  appointmentId: string,
): string {
  return `summary:${site}:${userId}:${patientId}:${appointmentId}`;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
