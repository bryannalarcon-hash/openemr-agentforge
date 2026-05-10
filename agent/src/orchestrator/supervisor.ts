/**
 * Supervisor sub-agent — orchestrator implementation behind the
 * SUPERVISOR_GRAPH_ENABLED feature flag.
 *
 * Trace shape (when LANGFUSE_BASE_URL is set):
 *
 *   http.POST /chat
 *     supervisor                            (tracer.span)
 *       tool.<retrieval-name>               (existing FHIR / chart tools)
 *       tool.submit_draft                   (the LLM's terminal tool)
 *       subagent.citation_finder            (T3 — attaches RAG citations)
 *       tool.submit_final_answer            (real verifier tool, runs judge_b)
 *         subagent.judge_b                  (T4 — per-citation Haiku judge)
 *
 * Each named span is a direct child of `supervisor`. The judge_b sub-
 * agent is parented to `tool.submit_final_answer` because Judge B is
 * conceptually a sub-step of "submitting the final answer" — see
 * agent/src/subagents/judge-b.ts.
 *
 * The DefaultOrchestrator (loop-runner-only) stays as the production
 * code path until the recorded eval baseline is bumped; T7 flips the
 * default ON.
 *
 * @package   AgentForge
 */

import type { Citation, FinalAnswer } from '../types/citations.ts';
import type { ConversationState, ChatMessage } from '../types/conversation.ts';
import type { ConversationStore, PatientContextLoader } from '../types/cache.ts';
import { ForbiddenError } from '../types/errors.ts';
import type { FhirClient } from '../types/fhir-client.ts';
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
import type { AttachedDocRef, Orchestrator, OrchestratorEvent } from '../types/orchestrator.ts';
import type {
    ToolContext,
    ToolDefinition,
    ToolHandler,
    ToolRegistry,
    ToolResult,
} from '../types/tools.ts';
import type { JudgeLlm, Verifier } from '../types/verify.ts';
import type { AnthropicMessages } from '../observability/llm-middleware.ts';

import { buildSummaryCard } from './context-builder.ts';
import { runLoop, type LoopRunnerOptions } from './loop-runner.ts';
import { buildSupervisorSystemPrompt } from './system-prompt-supervisor.ts';
import { makeTokenSwapper, type TokenRefreshHooks } from './refresh-token.ts';
import { buildSubmitDraft } from '../tools/submit-draft.ts';
import { buildSubmitFinalAnswer } from '../tools/submit-final-answer.ts';
import type { CitationFinder } from '../subagents/citation-finder.ts';
import type { JudgeB } from '../subagents/judge-b.ts';
import type {
    DocumentBytesResolver,
    ExtractionDbStore,
    ExtractionSessionStore,
} from '../extraction/types.ts';
import type { PdfExtractor } from '../extraction/pdf-extractor.ts';
import { buildIntakeExtractor } from '../tools/intake-extractor.ts';
import { replaceClaimMarkersWithLabels } from './marker-substitution.ts';

const DEFAULT_TTL_SECONDS = 30 * 60;
const MAX_ACCEPTED_DOC_IDS = 10;

export interface SupervisorOrchestratorDeps {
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
    readonly citationFinder: CitationFinder;
    readonly judgeB: JudgeB;
    /** Optional — when wired, the supervisor exposes the
     *  `intake_extractor` tool for chat-time document reads. Without
     *  this, the supervisor still works but loses the ability to read
     *  attached-document content beyond what the user message preamble
     *  carries. Mirrors the "optional cap" pattern used elsewhere in
     *  this dep-set for retriever and bundle. */
    readonly extractionStore?: ExtractionSessionStore;
    /** Optional tier-2 DB cache. When wired, intake_extractor consults
     *  `pending_extraction.extraction_json` (status='accepted_db' only)
     *  between the Redis miss and the VLM cold path. */
    readonly extractionDbStore?: ExtractionDbStore;
    /** Optional — when both are wired alongside `extractionStore`, the
     *  supervisor enables intake_extractor's tier-3 VLM cold path: on a
     *  Redis miss the tool re-fetches document bytes via FHIR and re-runs
     *  the VLM. Without these, intake_extractor reverts to its legacy
     *  "return not_found on Redis miss" behavior. The deps mirror what
     *  the /extract HTTP route uses, so production wires the same
     *  PdfExtractor + token source from main.ts. */
    readonly documentBytesResolver?: DocumentBytesResolver;
    readonly coldPathExtractor?: PdfExtractor;
}

export interface SupervisorOrchestratorOptions {
    readonly model?: string;
    readonly maxTokens?: number;
    readonly conversationTtlSeconds?: number;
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
    readonly attachedDocIds?: ReadonlyArray<string>;
    /** Plan §6 Group B Δ6 — richer attached-docs form (id + name + docType)
     *  passed through to citation_finder for source_doc_name backfill. */
    readonly attachedDocs?: ReadonlyArray<AttachedDocRef>;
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

function emptyState(
    args: ChatArgs,
    ttlSeconds: number,
    now: () => Date,
): ConversationState {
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

/**
 * A ToolRegistry that swaps `submit_final_answer` for `submit_draft`
 * in `list()` (so the LLM only sees submit_draft) but still resolves
 * the original handlers for every other tool. Used so the supervisor's
 * LLM has exactly the same FHIR/chart toolset as the production path
 * but terminates via submit_draft.
 *
 * `extras` is a list of additional handlers visible only to the
 * supervisor — currently `intake_extractor`, which is per-conversation
 * (it captures conversationId + attachedDocs in its closure) so it
 * cannot live in the shared base registry.
 */
function buildSupervisorRegistry(
    base: ToolRegistry,
    submitDraft: ToolHandler,
    extras: ReadonlyArray<ToolHandler> = [],
): ToolRegistry {
    const draftDef: ToolDefinition = submitDraft.definition;
    const extraByName = new Map<string, ToolHandler>();
    for (const h of extras) extraByName.set(h.definition.name, h);
    return {
        list(): ToolDefinition[] {
            return base.list()
                .filter((d) => d.name !== 'submit_final_answer')
                .concat(extras.map((h) => h.definition))
                .concat(draftDef);
        },
        get(name: string): ToolHandler | undefined {
            if (name === 'submit_draft') return submitDraft;
            const extra = extraByName.get(name);
            if (extra) return extra;
            // `submit_final_answer` is reachable only via the supervisor
            // controller's post-process step; the LLM doesn't see it.
            return base.get(name);
        },
        has(name: string): boolean {
            if (name === 'submit_draft') return true;
            if (extraByName.has(name)) return true;
            if (name === 'submit_final_answer') return false;
            return base.has(name);
        },
    };
}

export class SupervisorOrchestrator implements Orchestrator {
    private readonly deps: SupervisorOrchestratorDeps;
    private readonly opts: Required<Pick<SupervisorOrchestratorOptions, 'conversationTtlSeconds'>> & {
        model: string | undefined;
        maxTokens: number | undefined;
        now: () => Date;
    };
    private readonly fallbackOrchestrator: Orchestrator;

    constructor(
        deps: SupervisorOrchestratorDeps,
        fallback: Orchestrator,
        options: SupervisorOrchestratorOptions = {},
    ) {
        this.deps = deps;
        this.fallbackOrchestrator = fallback;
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
            // Wrap the entire turn in `supervisor`. Inside, the loop-runner's
            // tool spans become children; citation_finder + tool.submit_final_answer
            // run after the loop returns and also nest under supervisor.
            // We collect events into an array so they all live inside the
            // supervisor span, then yield them out in order. The alternative
            // (yielding from inside the span fn) is not supported by
            // tracer.span which expects a Promise<T> return.
            try {
                const events = await self.deps.tracer.span(
                    'supervisor',
                    () => self._runSupervisorTurn(args),
                );
                for (const ev of events) yield ev;
            } catch (err) {
                // Fail open — if the supervisor path throws unexpectedly,
                // fall back to the loop-runner so the user still gets an
                // answer. T7 keeps this fallback as a safety net even
                // after the supervisor becomes the default.
                if (err instanceof ForbiddenError) {
                    yield { type: 'stop', reason: `forbidden:${err.message}` };
                    return;
                }
                const msg = err instanceof Error ? err.message : String(err);
                yield {
                    type: 'token',
                    text: `⚠️ supervisor failed (${msg.slice(0, 120)}); falling back to loop runner.\n\n`,
                };
                for await (const ev of self.fallbackOrchestrator.chat(args)) {
                    yield ev;
                }
            }
        })();
    }

    /** Single supervisor turn — collects events into an array so the
     *  tracer.span() wrapper can hold them all under one supervisor
     *  span before yielding to the caller. */
    private async _runSupervisorTurn(args: ChatArgs): Promise<OrchestratorEvent[]> {
        const events: OrchestratorEvent[] = [];

        // 1. Load (or create) state.
        const existing = await this.deps.conversations.get(args.conversationId);
        let state: ConversationState;
        if (existing) {
            if (existing.userId !== args.userId || existing.patientId !== args.patientId) {
                throw new ForbiddenError(
                    `Conversation ${args.conversationId} does not match (userId, patientId)`,
                );
            }
            state = existing;
        } else {
            state = emptyState(args, this.opts.conversationTtlSeconds, this.opts.now);
        }

        // 2. Append the user message.
        const userMsg: ChatMessage = {
            role: 'user',
            content: args.userMessage,
            timestamp: this.opts.now().toISOString(),
        };
        state.messages.push(userMsg);

        // 3. Load patient bundle (resilient — emptyBundle on failure).
        let fhirToken = args.userToken;
        let bundle;
        try {
            if (process.env['AGENT_HMAC_SECRET']) {
                const sys = await this.deps.tokens.getSystemToken();
                fhirToken = sys.access_token;
            }
            bundle = await this.deps.contextLoader.load({
                site: args.siteId,
                userId: args.userId,
                userToken: fhirToken,
                patientId: args.patientId,
            });
        } catch (loadErr) {
            if (loadErr instanceof ForbiddenError) throw loadErr;
            bundle = emptyBundle(args);
            events.push({
                type: 'token',
                text: '⚠️  I could not load the patient chart for this turn ('
                    + (loadErr instanceof Error ? loadErr.message.slice(0, 120) : 'unknown error')
                    + '). Answering from attached documents and general knowledge only.\n\n',
            });
        }

        // 4. Build supervisor system prompt + summary card.
        const summaryCard = buildSummaryCard(bundle);
        const systemPrompt = buildSupervisorSystemPrompt({ summaryCard });

        // 5. Tool context + token-refresh hooks.
        const swapper = makeTokenSwapper({
            patientId: args.patientId,
            userId: args.userId,
            ...(args.appointmentId !== undefined ? { appointmentId: args.appointmentId } : {}),
            siteId: args.siteId,
            bundle,
            authToken: fhirToken,
            fhir: this.deps.fhir,
            knowledge: this.deps.knowledge,
        });
        let userToken: UserAuthToken = {
            access_token: fhirToken,
            expires_at: new Date(this.opts.now().getTime() + 60 * 60 * 1000).toISOString(),
            scopes: [],
            userId: args.userId,
            patientId: args.patientId,
        };
        const tokenRefresh: TokenRefreshHooks = {
            tokens: this.deps.tokens,
            getCurrentToken: () => userToken,
            applyRefreshedToken: (refreshed) => {
                userToken = refreshed;
                swapper.swap(refreshed.access_token);
            },
        };

        // 6. Build the supervisor's tool registry — submit_draft replaces
        // submit_final_answer in the LLM's view. When the deployment
        // wired an extraction store, also expose `intake_extractor` so
        // the LLM can read attached-document content mid-conversation.
        // The handler is per-conversation (captures conversationId +
        // attachedDocs in its closure) so it must be built fresh each
        // turn rather than shared at the base-registry layer.
        const submitDraft = buildSubmitDraft();
        const extras: ToolHandler[] = [];
        if (this.deps.extractionStore !== undefined) {
            extras.push(buildIntakeExtractor({
                extractionStore: this.deps.extractionStore,
                conversationId: String(args.conversationId),
                ...(args.attachedDocs ? { attachedDocs: args.attachedDocs } : {}),
                tracer: this.deps.tracer,
                ...(this.deps.extractionDbStore !== undefined
                    ? { extractionDbStore: this.deps.extractionDbStore }
                    : {}),
                ...(this.deps.documentBytesResolver !== undefined
                    ? { documentBytesResolver: this.deps.documentBytesResolver }
                    : {}),
                ...(this.deps.coldPathExtractor !== undefined
                    ? { coldPathExtractor: this.deps.coldPathExtractor }
                    : {}),
                tokens: this.deps.tokens,
            }));
        }
        const supervisorRegistry = buildSupervisorRegistry(this.deps.tools, submitDraft, extras);

        // 7. Drive the loop runner with terminalToolName='submit_draft'.
        const loopOptions: LoopRunnerOptions = {
            ...(this.opts.model !== undefined ? { model: this.opts.model } : {}),
            ...(this.opts.maxTokens !== undefined ? { maxTokens: this.opts.maxTokens } : {}),
        };
        const runner = runLoop({
            state,
            toolContext: swapper.ctx,
            anthropic: this.deps.anthropic,
            registry: supervisorRegistry,
            systemPrompt,
            options: loopOptions,
            tokenRefresh,
            tracer: this.deps.tracer,
            terminalToolName: 'submit_draft',
        });

        let draft: FinalAnswer | null = null;
        let stopReason: string | null = null;
        try {
            for await (const event of runner) {
                if (event.type === 'final') {
                    draft = event.answer;
                    // Don't yield the loop-runner's 'final' yet — it carries
                    // the uncited draft; we yield the cited+verified version
                    // after citation_finder and judge_b run.
                } else if (event.type === 'stop') {
                    stopReason = event.reason;
                    events.push(event);
                } else {
                    events.push(event);
                }
            }
        } finally {
            state.lastActivityAt = this.opts.now().toISOString();
            state.ttlExpiresAt = new Date(
                this.opts.now().getTime() + this.opts.conversationTtlSeconds * 1000,
            ).toISOString();
            if (args.attachedDocIds && args.attachedDocIds.length > 0) {
                state.acceptedDocIds = mergeAcceptedDocIds(
                    state.acceptedDocIds,
                    args.attachedDocIds,
                );
            }
            await this.deps.conversations.put(state);
        }

        if (draft === null) {
            // No draft — loop terminated abnormally (max_tokens, hard ceiling,
            // refusal). The stop event is already in events[]; nothing more
            // for citation_finder / judge_b to do.
            void stopReason;
            return events;
        }

        // 8. Citation finder — attach guideline citations to [claim:N] markers,
        // and backfill source_doc_name on document citations from
        // args.attachedDocs (Plan §6 Group B Δ6).
        const acceptedDocIds = state.acceptedDocIds ?? [];
        const cited = await this.deps.citationFinder.attach({
            draft,
            ctx: swapper.ctx,
            acceptedDocIds,
            ...(args.attachedDocs ? { attachedDocs: args.attachedDocs } : {}),
        });

        // Q9 — Defense-in-depth bbox backfill on document citations. The
        // supervisor system prompt asks the LLM to copy `bbox` when citing
        // an attached document, but compliance varies across runs. Look up
        // the cached extraction (already in Redis from upload-time
        // /extract OR Q7 cold-path write-back) and copy the matching
        // field's bbox onto any document citation that's missing it.
        // Best-effort: any failure silently leaves bbox absent (chip falls
        // back to page-only highlight).
        if (this.deps.extractionStore !== undefined) {
            await backfillDocumentBboxFromStore({
                store: this.deps.extractionStore,
                conversationId: String(args.conversationId),
                citations: cited.citations,
            });
        }

        // 9. submit_final_answer — runs judge_b sub-agent inside.
        const submitFinalAnswer = buildSubmitFinalAnswer({
            verifier: this.deps.verifier,
            judgeLlm: this.deps.judgeLlm,
        });
        const sfaInput = {
            answer: cited.answer,
            citations: cited.citations.map((c) => ({
                resource_type: c.resourceType,
                resource_id: c.resourceId,
                claim: c.claim,
                ...(c.field !== undefined ? { field: c.field } : {}),
                ...(c.sourceVersionId !== undefined ? { source_version_id: c.sourceVersionId } : {}),
                ...(c.source_type !== undefined ? { source_type: c.source_type } : {}),
                ...(c.page_or_section !== undefined ? { page_or_section: c.page_or_section } : {}),
                ...(c.field_or_chunk_id !== undefined ? { field_or_chunk_id: c.field_or_chunk_id } : {}),
                ...(c.quote_or_value !== undefined ? { quote_or_value: c.quote_or_value } : {}),
                ...(c.bbox !== undefined ? { bbox: c.bbox } : {}),
            })),
            confidence: cited.confidence,
            ...(cited.uncertainties !== undefined ? { uncertainties: cited.uncertainties } : {}),
            ...(cited.refusals !== undefined ? { refusals: cited.refusals } : {}),
        };

        // submit_final_answer requires citations.minItems=1; if the draft
        // produced no claims, skip SFA + judge_b and just yield the draft
        // text as-is (no verification possible without claims). The
        // marker-substitution still runs — but on a citation-less draft
        // it's a no-op apart from stripping any orphan [claim:N] tokens.
        if (sfaInput.citations.length === 0) {
            const substituted: FinalAnswer = {
                ...cited,
                answer: replaceClaimMarkersWithLabels(cited.answer, cited.citations),
            };
            events.push({ type: 'final', answer: substituted });
            return events;
        }

        // tool.submit_final_answer span wraps BOTH the existing
        // class-A/B/C verifier (inside SFA's handler) AND the new judge_b
        // sub-agent. Per the supervisor architecture: SFA "triggers"
        // judge_b — they live in the same span so the trace shape
        // reflects the conceptual handoff.
        const verifiedAnswer = await this.deps.tracer.span(
            'tool.submit_final_answer',
            async (span) => {
                const sfaResult = await submitFinalAnswer.execute(sfaInput, swapper.ctx);
                span.setStatus(sfaResult.status === 'ok' ? 'ok' : 'error');
                let finalAnswer: FinalAnswer = cited;
                if (
                    sfaResult.status === 'ok'
                    && sfaResult.data
                    && typeof sfaResult.data === 'object'
                ) {
                    const data = sfaResult.data as { final?: FinalAnswer };
                    if (data.final) finalAnswer = data.final;
                }
                // Judge B nests under tool.submit_final_answer because
                // it's the per-citation source check that "submitting the
                // final answer" requires before the answer ships.
                return this.deps.judgeB.verify({
                    answer: finalAnswer,
                    ctx: swapper.ctx,
                    verifierFailures: extractVerifierFailures(sfaResult),
                });
            },
            { toolName: 'submit_final_answer' },
        );

        // Q5 Part B — substitute every [claim:N] marker with a short
        // readable label drawn from the corresponding citation. Done at
        // the supervisor boundary (after citation_finder + judge_b have
        // populated the array) so the prose reaching SSE matches the
        // chip row beneath the answer. citations[] stays unchanged on
        // the wire — only the answer text changes.
        const substituted: FinalAnswer = {
            ...verifiedAnswer,
            answer: replaceClaimMarkersWithLabels(verifiedAnswer.answer, verifiedAnswer.citations),
        };
        events.push({ type: 'final', answer: substituted });
        return events;
    }

    async briefing(args: BriefingArgs): Promise<FinalAnswer> {
        // Briefing is a single-shot path with no supervisor benefits;
        // delegate to the loop-runner orchestrator so we don't fork the
        // briefing render path twice.
        return this.fallbackOrchestrator.briefing(args);
    }
}

function extractVerifierFailures(result: ToolResult): unknown[] {
    if (result.status !== 'error') return [];
    if (typeof result.data !== 'object' || result.data === null) return [];
    const failures = (result.data as { failures?: unknown }).failures;
    return Array.isArray(failures) ? failures : [];
}

/** Q9 — Best-effort bbox backfill for `source_type='document'` citations.
 *  Mutates each citation in place. Looks up the cached extraction by
 *  (conversationId, documentId) and finds the matching field by
 *  `field_or_chunk_id`; copies that field's `citation.bbox` onto the
 *  Citation if it's not already set. Any extractionStore error / cache
 *  miss is swallowed — the chat-side modal degrades gracefully to the
 *  page-only highlight when bbox is absent.
 *
 *  Exported for unit testing (Q9). Production callers go through the
 *  supervisor's chat path, which invokes this once per turn. */
export async function backfillDocumentBboxFromStore(args: {
    store: ExtractionSessionStore;
    conversationId: string;
    citations: Citation[];
}): Promise<void> {
    // De-duplicate the lookups: one extraction per document_id, even
    // when the LLM cited multiple fields from the same document.
    const docIdsNeeded = new Set<string>();
    for (const c of args.citations) {
        if (c.source_type === 'document' && c.bbox === undefined && c.resourceId.length > 0) {
            docIdsNeeded.add(c.resourceId);
        }
    }
    if (docIdsNeeded.size === 0) return;

    const cache = new Map<string, unknown>();
    for (const docId of docIdsNeeded) {
        try {
            const result = await args.store.get({ conversationId: args.conversationId, documentId: docId });
            if (result !== null) cache.set(docId, result.data);
        } catch {
            /* swallow — backfill is non-load-bearing */
        }
    }

    for (const c of args.citations) {
        if (c.source_type !== 'document' || c.bbox !== undefined) continue;
        const data = cache.get(c.resourceId);
        if (typeof data !== 'object' || data === null) continue;
        const root = data as Record<string, unknown>;
        const candidates: ReadonlyArray<unknown> = Array.isArray(root['fields'])
            ? (root['fields'] as ReadonlyArray<unknown>)
            : Array.isArray(root['medications'])
                ? (root['medications'] as ReadonlyArray<unknown>)
                : [];
        const wantedKey = c.field_or_chunk_id ?? '';
        // First pass: exact field_or_chunk_id match (the LLM-precise path).
        let matched = false;
        for (const f of candidates) {
            if (typeof f !== 'object' || f === null) continue;
            const cit = (f as Record<string, unknown>)['citation'];
            if (typeof cit !== 'object' || cit === null) continue;
            const fieldId = (cit as Record<string, unknown>)['field_or_chunk_id'];
            if (typeof fieldId !== 'string' || fieldId !== wantedKey || wantedKey === '') continue;
            const bbox = (cit as Record<string, unknown>)['bbox'];
            if (Array.isArray(bbox) && bbox.length === 4 && bbox.every((n) => typeof n === 'number')) {
                c.bbox = bbox as [number, number, number, number];
                matched = true;
            }
            break;
        }
        if (matched) continue;

        // Fallback: when the LLM omitted field_or_chunk_id, pick the
        // first cite-able field that has a bbox. Imperfect — the bbox
        // may not exactly match the claim — but the chat-side modal
        // showing *some* in-document region beats showing none. The
        // page hint (citation.page_or_section) still narrows the
        // visual context.
        for (const f of candidates) {
            if (typeof f !== 'object' || f === null) continue;
            const cit = (f as Record<string, unknown>)['citation'];
            if (typeof cit !== 'object' || cit === null) continue;
            const bbox = (cit as Record<string, unknown>)['bbox'];
            if (Array.isArray(bbox) && bbox.length === 4 && bbox.every((n) => typeof n === 'number')) {
                c.bbox = bbox as [number, number, number, number];
                break;
            }
        }
    }
}

/** Factory mirroring `buildOrchestrator()` from agent.ts — `fallback` is
 *  the loop-runner orchestrator the supervisor falls back to on failure
 *  AND the orchestrator that handles the briefing path. */
export function buildSupervisorOrchestrator(
    deps: SupervisorOrchestratorDeps,
    fallback: Orchestrator,
    options: SupervisorOrchestratorOptions = {},
): Orchestrator {
    return new SupervisorOrchestrator(deps, fallback, options);
}
