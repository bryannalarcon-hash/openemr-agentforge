/**
 * DefaultOrchestrator + buildOrchestrator factory — wires loop-runner +
 * briefing + system-prompt + context-builder behind the §4.6.2
 * `Orchestrator` interface.
 *
 * The orchestrator owns the per-turn lifecycle:
 *   1. Load (or create) a `ConversationState` keyed by conversationId.
 *   2. Reject if `(userId, patientId)` does not match the existing state.
 *   3. Load the patient bundle through PatientContextLoader.
 *   4. Build the summary card + system prompt.
 *   5. Stream `OrchestratorEvent`s out of the loop runner.
 *   6. Persist the updated state at end-of-turn.
 *
 * Briefing path is mostly the same minus the loop — single-shot LLM call
 * with verification inline.
 *
 * @package   AgentForge
 */

import type { FinalAnswer } from '../types/citations.ts';
import type { ConversationState, ChatMessage } from '../types/conversation.ts';
import type { ConversationStore, PatientContextLoader } from '../types/cache.ts';
import { ForbiddenError } from '../types/errors.ts';
import type { FhirClient } from '../types/fhir-client.ts';
import type { CodedValue } from '../types/fhir.ts';
import type {
  AppointmentId,
  ConversationId,
  PatientId,
  SiteId,
  UserId,
} from '../types/ids.ts';
import type { KnowledgeAssets } from '../types/knowledge.ts';
import type { TokenSource, UserAuthToken } from '../types/oauth.ts';
import type { LlmTracer } from '../types/observability.ts';
import type {
  Orchestrator,
  OrchestratorEvent,
} from '../types/orchestrator.ts';
import type { ToolContext, ToolRegistry } from '../types/tools.ts';
import type { JudgeLlm, Verifier } from '../types/verify.ts';
import type { AnthropicMessages } from '../observability/llm-middleware.ts';

import { renderBriefing } from './briefing.ts';
import { buildSummaryCard } from './context-builder.ts';
import { runLoop, type LoopRunnerOptions } from './loop-runner.ts';
import { buildSystemPrompt } from './system-prompt.ts';
import {
  makeTokenSwapper,
  type TokenRefreshHooks,
} from './refresh-token.ts';

const DEFAULT_TTL_SECONDS = 30 * 60;

/**
 * Optional per-conversation appointment lookup. The orchestrator uses
 * this to surface the reason-for-visit + practitioner specialty in the
 * chat-path system prompt when an appointmentId is bound to the turn.
 *
 * Default is a no-op (returns `null`) — the chat path does not require
 * appointment context, only the briefing path does.
 */
export interface AppointmentContext {
  readonly reasonCode?: CodedValue | null;
  readonly reasonText?: string | null;
  readonly practitionerSpecialty?: string | null;
  readonly practitionerName?: string | null;
}

export interface AppointmentContextResolver {
  resolve(appointmentId: AppointmentId): Promise<AppointmentContext | null>;
}

export interface OrchestratorDeps {
  readonly anthropic: AnthropicMessages;
  readonly contextLoader: PatientContextLoader;
  readonly tools: ToolRegistry;
  readonly verifier: Verifier;
  readonly conversations: ConversationStore;
  readonly tracer: LlmTracer;
  readonly tokens: TokenSource;
  readonly judgeLlm: JudgeLlm;
  readonly fhir: FhirClient;
  readonly knowledge: KnowledgeAssets;
  /** Optional briefing-context resolver (default: no-op). */
  readonly appointments?: AppointmentContextResolver;
  /**
   * Optional Layer-2 (briefing) cache. When supplied, briefing() checks
   * for a pre-rendered summary before re-minting; misses fall through to
   * the live render and write back. Without this, prewarm-warmed entries
   * are never read and every request re-mints.
   */
  readonly summaryCache?: import('../cache/summary-cache.ts').RedisSummaryCache;
  /** Briefing TTL (seconds) for summaries written on miss. Default 3600. */
  readonly briefingTtlSeconds?: number;
}

export interface OrchestratorOptions {
  readonly model?: string;
  readonly maxTokens?: number;
  readonly conversationTtlSeconds?: number;
  /**
   * Inject a clock so tests can deterministically assert
   * `lastActivityAt` / `ttlExpiresAt` snapshots.
   */
  readonly now?: () => Date;
}

interface ChatArgs {
  readonly conversationId: ConversationId;
  readonly userId: UserId;
  readonly userToken: string;
  readonly patientId: PatientId;
  readonly siteId: SiteId;
  readonly appointmentId?: AppointmentId;
  readonly userMessage: string;
  /**
   * W2 citation continuity: doc ids attached to this conversation
   * (Accept-for-Conversation outcomes). Merged into
   * `state.acceptedDocIds` (union, dedup) before persistence so follow-
   * up turns can rebuild doc context even if the client forgets to
   * resend `attachedDocs[]`.
   */
  readonly attachedDocIds?: ReadonlyArray<string>;
}

/**
 * Cap on how many accept-for-conversation doc ids we persist on a
 * single ConversationState. The HTTP handler reads this back to build
 * doc-context blocks; the LLM sees one block per id, so an unbounded
 * list would balloon the prompt.
 */
const MAX_ACCEPTED_DOC_IDS = 10;

/** Union+dedup of two doc-id lists, capped at the last N entries. */
function mergeAcceptedDocIds(
  prev: ReadonlyArray<string> | undefined,
  next: ReadonlyArray<string> | undefined,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const all = [...(prev ?? []), ...(next ?? [])];
  for (const id of all) {
    if (typeof id !== 'string' || id.length === 0) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  if (out.length > MAX_ACCEPTED_DOC_IDS) {
    return out.slice(out.length - MAX_ACCEPTED_DOC_IDS);
  }
  return out;
}

interface BriefingArgs {
  readonly userId: UserId;
  readonly patientId: PatientId;
  readonly siteId: SiteId;
  readonly appointmentId: AppointmentId;
  readonly userToken?: string;
  readonly clinicianRole?: string;
}

function nowDefault(): Date {
  return new Date();
}

/** Minimal placeholder bundle when contextLoader.load fails. The
 *  systemPrompt / summaryCard tolerate empty arrays and an "unknown
 *  patient" identity — the only fields strictly required by downstream
 *  builders are `patient.id`, `patient.name`, and `patient.dob`. */
function emptyBundle(args: ChatArgs): import('../types/bundle.ts').PatientBundle {
  const fetchedAt = new Date().toISOString();
  return {
    patient: {
      id: args.patientId,
      mrn: '',
      name: { family: '', given: [] },
      dob: '0000-00-00',
      sex: 'unknown',
      raw: {
        resourceType: 'Patient',
        id: String(args.patientId),
        meta: { lastUpdated: fetchedAt, versionId: '0' },
      },
    },
    conditions: [],
    medications: [],
    allergies: [],
    observations: [],
    encounters: [],
    meta: {
      fetchedAt,
      site: args.siteId,
      sourceVersionIds: {},
      ttlExpiresAt: fetchedAt,
    },
  };
}

function emptyState(args: ChatArgs, ttlSeconds: number, now: () => Date): ConversationState {
  const t = now();
  const ttl = new Date(t.getTime() + ttlSeconds * 1000);
  const state: ConversationState = {
    id: args.conversationId,
    patientId: args.patientId,
    userId: args.userId,
    siteId: args.siteId,
    messages: [],
    toolCalls: [],
    startedAt: t.toISOString(),
    lastActivityAt: t.toISOString(),
    ttlExpiresAt: ttl.toISOString(),
  };
  if (args.appointmentId !== undefined) {
    state.appointmentId = args.appointmentId;
  }
  return state;
}

export class DefaultOrchestrator implements Orchestrator {
  private readonly deps: OrchestratorDeps;
  private readonly opts: Required<Pick<OrchestratorOptions, 'conversationTtlSeconds'>> & {
    model: string | undefined;
    maxTokens: number | undefined;
    now: () => Date;
  };

  constructor(deps: OrchestratorDeps, options: OrchestratorOptions = {}) {
    this.deps = deps;
    this.opts = {
      conversationTtlSeconds: options.conversationTtlSeconds ?? DEFAULT_TTL_SECONDS,
      model: options.model,
      maxTokens: options.maxTokens,
      now: options.now ?? nowDefault,
    };
  }

  chat(args: ChatArgs): AsyncIterable<OrchestratorEvent> {
    const self = this;
    return (async function* (): AsyncGenerator<OrchestratorEvent> {
      try {
        // 1. Load (or create) state. Reject mismatches eagerly.
        const existing = await self.deps.conversations.get(args.conversationId);
        let state: ConversationState;
        if (existing) {
          if (existing.userId !== args.userId || existing.patientId !== args.patientId) {
            throw new ForbiddenError(
              `Conversation ${args.conversationId} does not match (userId, patientId)`,
            );
          }
          state = existing;
        } else {
          state = emptyState(args, self.opts.conversationTtlSeconds, self.opts.now);
        }

        // 2. Append the new user message before driving the loop.
        const userMsg: ChatMessage = {
          role: 'user',
          content: args.userMessage,
          timestamp: self.opts.now().toISOString(),
        };
        state.messages.push(userMsg);

        // 3. Load the patient bundle.
        //
        // When the agent is gated by HMAC auth (AGENT_HMAC_SECRET set),
        // args.userToken is an HMAC JWT signed by tab.php — meaningful
        // ONLY at the agent. OpenEMR's FHIR endpoint doesn't recognize
        // it (returns 401). For FHIR fetches we substitute the agent's
        // own SMART Backend Services system token so the upstream call
        // succeeds. The userId in args (extracted from the HMAC JWT's
        // sub) still drives ACL + cache keys + audit log attribution.
        //
        // Resilience: if the system-token mint OR the bundle load throws
        // (e.g. OpenEMR's OAuth client_credentials is mis-registered, the
        // FHIR endpoint is down, a transient 502), we degrade gracefully
        // to an empty patient bundle instead of bailing the whole chat
        // turn. The user still gets an answer — based on attached doc
        // context + general knowledge — and a `token` event tells them
        // the chart wasn't loaded so claims about "current meds" carry
        // a caveat. Without this, every transient FHIR hiccup produces
        // a blank reply bubble (the user-visible symptom of the
        // `orchestrator_error:OAuth token request failed` stop event).
        let fhirToken = args.userToken;
        let bundle;
        let bundleLoadFailed = false;
        try {
          if (process.env['AGENT_HMAC_SECRET']) {
            const sys = await self.deps.tokens.getSystemToken();
            fhirToken = sys.access_token;
          }
          bundle = await self.deps.contextLoader.load({
            site: args.siteId,
            userId: args.userId,
            userToken: fhirToken,
            patientId: args.patientId,
          });
        } catch (loadErr) {
          if (loadErr instanceof ForbiddenError) {
            throw loadErr; // ACL denial — caller must see this as 403, not a soft fail.
          }
          bundleLoadFailed = true;
          bundle = emptyBundle(args);
          yield {
            type: 'token',
            text: '⚠️  I could not load the patient chart for this turn ('
              + (loadErr instanceof Error ? loadErr.message.slice(0, 120) : 'unknown error')
              + '). Answering from attached documents and general knowledge only — '
              + 'do not rely on me for active-medication / allergy / problem lists right now.\n\n',
          };
        }

        // 4. Build the system prompt + summary card.
        const summaryCard = buildSummaryCard(bundle);
        let appointmentCtx: AppointmentContext | null = null;
        if (args.appointmentId && self.deps.appointments) {
          appointmentCtx = await self.deps.appointments.resolve(args.appointmentId);
        }
        const systemPrompt = buildSystemPrompt({
          mode: 'chat',
          summaryCard,
          appointmentReason: appointmentCtx?.reasonCode ?? null,
          appointmentReasonText: appointmentCtx?.reasonText ?? null,
          practitionerSpecialty: appointmentCtx?.practitionerSpecialty ?? null,
          practitionerName: appointmentCtx?.practitionerName ?? null,
        });

        // 5. Build the ToolContext + token-refresh hooks.
        const swapper = makeTokenSwapper({
          patientId: args.patientId,
          userId: args.userId,
          ...(args.appointmentId !== undefined ? { appointmentId: args.appointmentId } : {}),
          siteId: args.siteId,
          bundle,
          // Same swap as the bundle load above: tools also call FHIR
          // (e.g. verifier re-fetches), so they need a token OpenEMR
          // accepts. fhirToken is the system token in HMAC mode.
          authToken: fhirToken,
          fhir: self.deps.fhir,
          knowledge: self.deps.knowledge,
        });

        let userToken: UserAuthToken = {
          access_token: fhirToken,
          // Synthesized envelope — the orchestrator does not own token
          // metadata in this code path; the real refresh path in the HTTP
          // layer (S11) will pass through a richer object.
          expires_at: new Date(self.opts.now().getTime() + 60 * 60 * 1000).toISOString(),
          scopes: [],
          userId: args.userId,
          patientId: args.patientId,
        };
        const tokenRefresh: TokenRefreshHooks = {
          tokens: self.deps.tokens,
          getCurrentToken: () => userToken,
          applyRefreshedToken: (refreshed) => {
            userToken = refreshed;
            swapper.swap(refreshed.access_token);
          },
        };

        // 6. Drive the loop, persist state at end-of-turn.
        const loopOptions: LoopRunnerOptions = {
          ...(self.opts.model !== undefined ? { model: self.opts.model } : {}),
          ...(self.opts.maxTokens !== undefined ? { maxTokens: self.opts.maxTokens } : {}),
        };

        const runner = runLoop({
          state,
          toolContext: swapper.ctx,
          anthropic: self.deps.anthropic,
          registry: self.deps.tools,
          systemPrompt,
          options: loopOptions,
          tokenRefresh,
          tracer: self.deps.tracer,
        });

        try {
          for await (const event of runner) {
            yield event;
          }
        } finally {
          state.lastActivityAt = self.opts.now().toISOString();
          state.ttlExpiresAt = new Date(
            self.opts.now().getTime() + self.opts.conversationTtlSeconds * 1000,
          ).toISOString();
          // W2 citation continuity: merge any newly-attached doc ids from
          // this turn's request into the persisted list. Survives page
          // refresh and a dropped panel.js attachment map.
          if (args.attachedDocIds && args.attachedDocIds.length > 0) {
            state.acceptedDocIds = mergeAcceptedDocIds(state.acceptedDocIds, args.attachedDocIds);
          }
          await self.deps.conversations.put(state);
        }
      } catch (err) {
        if (err instanceof ForbiddenError) {
          yield { type: 'stop', reason: `forbidden:${err.message}` };
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        yield { type: 'stop', reason: `orchestrator_error:${msg}` };
      }
    })();
  }

  async briefing(args: BriefingArgs): Promise<FinalAnswer> {
    // Layer-2 cache check FIRST — prewarm writes here, but pre-fix the
    // live path never read it so every request was cold (~6s) even when
    // the cache had a fresh entry.
    if (this.deps.summaryCache) {
      const cached = await this.deps.summaryCache.get(
        args.siteId,
        args.userId,
        args.patientId,
        args.appointmentId,
      );
      if (cached !== null) {
        // Returned shape mirrors a freshly-rendered FinalAnswer; the
        // summary cache only persists `answer` text (citations are
        // verifier output, not always present on cached entries).
        return { answer: cached, citations: [], confidence: 'medium' };
      }
    }

    // Resolve the auth token. user-token path: caller provides it.
    // system-token path: mint via TokenSource.getSystemToken.
    let authToken: string;
    if (args.userToken !== undefined) {
      authToken = args.userToken;
    } else {
      const sys = await this.deps.tokens.getSystemToken();
      authToken = sys.access_token;
    }

    // Load the patient bundle (the contextLoader ignores the token's
    // origin — same shape for both paths).
    const bundle = await this.deps.contextLoader.load({
      site: args.siteId,
      userId: args.userId,
      userToken: authToken,
      patientId: args.patientId,
    });

    // Resolve appointment context (best-effort; falls back to null).
    let apptCtx: AppointmentContext | null = null;
    if (this.deps.appointments) {
      apptCtx = await this.deps.appointments.resolve(args.appointmentId);
    }

    const answer = await renderBriefing(
      {
        anthropic: this.deps.anthropic,
        verifier: this.deps.verifier,
        judgeLlm: this.deps.judgeLlm,
        fhir: this.deps.fhir,
        knowledge: this.deps.knowledge,
        tracer: this.deps.tracer,
      },
      {
        bundle,
        userId: args.userId,
        patientId: args.patientId,
        authToken,
        appointmentReason: apptCtx?.reasonCode ?? null,
        appointmentReasonText: apptCtx?.reasonText ?? null,
        practitionerSpecialty: apptCtx?.practitionerSpecialty ?? null,
        practitionerName: apptCtx?.practitionerName ?? null,
        clinicianRole: args.clinicianRole ?? null,
        ...(this.opts.model !== undefined ? { model: this.opts.model } : {}),
        ...(this.opts.maxTokens !== undefined ? { maxTokens: this.opts.maxTokens } : {}),
      },
    );

    // Write back so the next request (or reload) hits the warm path.
    if (this.deps.summaryCache) {
      const ttl = this.deps.briefingTtlSeconds ?? 3600;
      await this.deps.summaryCache.set(
        args.siteId,
        args.userId,
        args.patientId,
        args.appointmentId,
        answer.answer,
        ttl,
      ).catch(() => undefined);
    }

    return answer;
  }
}

/**
 * Factory matching the §4.6.2 contract. Wires the production
 * orchestrator with the supplied dependency surface.
 */
export function buildOrchestrator(
  deps: OrchestratorDeps,
  options: OrchestratorOptions = {},
): Orchestrator {
  return new DefaultOrchestrator(deps, options);
}

// The ToolContext passed into ToolRegistry handlers. Re-exported here so
// adapters that wrap the orchestrator can construct one without reaching
// into the types barrel themselves.
export type { ToolContext };
