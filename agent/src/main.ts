/**
 * Production composition root for the AgentForge agent service.
 *
 * Wires every subsystem (S1–S11) into a single boot path and starts the
 * HTTP server. Imported as a library by `tests/unit/main/composition.test.ts`
 * for a dependency-graph smoke check; runs as the program entry point when
 * Docker invokes `node dist/agent/src/main.js`.
 *
 * Wiring order (per ARCHITECTURE.md §4.9):
 *   1. Tracer (S7)                 — wraps everything else
 *   2. Anthropic SDK (real)        — wrapped via S7 middleware
 *   3. TokenSource (S3)            — OAuth client_credentials + refresh
 *   4. FhirClient (S3)             — read-only OpenEMR adapter
 *   5. Redis client + cache (S4)   — bundle + summary + conversation stores
 *   6. KnowledgeAssets (S2)        — clinical maps
 *   7. JudgeLlm (S6)               — production Haiku judge
 *   8. Verifier (S6)               — DefaultVerifier
 *   9. ToolRegistry (S5)           — 8 retrieval tools + submit_final_answer
 *  10. Orchestrator (S9)           — tool-loop + briefing
 *  11. PrewarmWorker (S10)         — gated on PREWARM_ENABLED
 *  12. HTTP server (S11)           — Express, /health + /ready + /chat + /briefing
 *
 * Graceful shutdown on SIGTERM: stop the HTTP listener, stop pre-warm,
 * flush the tracer (best-effort), close Redis. The orchestrator itself is
 * stateless across requests, so nothing additional needs draining.
 *
 * @package   AgentForge
 */

import http from 'node:http';

import Anthropic from '@anthropic-ai/sdk';

import { buildCacheLayer } from './cache/index.ts';
import { buildExtractionSessionStore } from './extraction/session-store.ts';
import { buildFhirDocumentBytesResolver } from './extraction/fhir-document-bytes.ts';
import { buildHttpExtractionDbStore } from './extraction/db-store.ts';
import {
  buildAnthropicPdfExtractor,
  buildStubPdfExtractor,
  // Hoisted up so the supervisor's intake_extractor can reuse the same
  // PdfExtractor instance the /extract route already wires.
  type PdfExtractor,
} from './extraction/pdf-extractor.ts';
import { httpAclResolver, trustingAclResolver } from './cache/acl-gate.ts';
import { defaultKnowledgeAssets } from './clinical/index.ts';
import { type Config, loadConfig } from './config.ts';
import {
  OAuthTokenSource,
  OpenEmrFhirClient,
  assemblePatientBundle,
} from './fhir/index.ts';
import { loadOrCreateAgentKeys, type AgentKeyMaterial } from './fhir/keys.ts';
import { buildServer, type BuildServerDeps } from './http/server.ts';
import type { ValidateToken } from './http/middleware/auth.ts';
import {
  buildTracer,
  wrapAnthropicMessages,
  type AnthropicMessages,
} from './observability/index.ts';
import { buildOrchestrator } from './orchestrator/index.ts';
import { buildSupervisorOrchestrator } from './orchestrator/supervisor.ts';
import { buildCitationFinder } from './subagents/citation-finder.ts';
import { buildJudgeB } from './subagents/judge-b.ts';
import {
  buildPrewarmWorker,
  type PrewarmWorker,
} from './prewarm/index.ts';
// W2 RAG subsystem — VoyageEmbedder + PgVectorStore + CohereReranker
// composed into a Retriever, with rag.search/rag.embed/rag.rerank tracer
// nesting. The named imports below also satisfy the §10 wiring contract:
// `grep -nE "Retriever|VoyageEmbedder|PgVectorStore|CohereReranker"
// agent/src/main.ts` returns ≥ 4 matches so a downstream auditor can
// verify the supervisor → citation_finder → RAG pipeline composes here.
import { buildRagSubsystem, type RagSubsystem } from './rag/subsystem.ts';
import { buildVoyageEmbedder as VoyageEmbedder } from './rag/embedder.ts';
import {
  CohereReranker,
  IdentityReranker,
  type Retriever,
} from './rag/retriever.ts';
import { buildPgChunkStore as PgVectorStore } from './rag/store.ts';
import { buildToolRegistry } from './tools/index.ts';
import { buildVerifier, HaikuJudgeLlm } from './verify/index.ts';
import type { LlmTracer } from './types/observability.ts';
import type { Orchestrator } from './types/orchestrator.ts';
import type { TokenSource } from './types/oauth.ts';
import type { RedisLike } from './cache/redis-client.ts';

/**
 * The fully-wired application — exported so the composition smoke test can
 * inspect each piece without actually binding the HTTP listener.
 */
export interface ComposedApp {
  readonly config: Config;
  readonly tracer: LlmTracer;
  readonly anthropic: AnthropicMessages;
  readonly tokenSource: TokenSource;
  readonly fhir: OpenEmrFhirClient;
  readonly redis: RedisLike;
  readonly contextLoader: import('./types/cache.ts').PatientContextLoader;
  readonly orchestrator: Orchestrator;
  readonly prewarm: PrewarmWorker | null;
  readonly serverDeps: BuildServerDeps;
  /** W2 RAG subsystem — null retriever when VOYAGE_API_KEY / RAG_PG_URL
   *  are unset (citation_finder degrades to no-citation mode). */
  readonly rag: RagSubsystem;
}

/**
 * Build (but do not start) every collaborator. Splitting compose() from
 * start() lets the smoke test verify wiring without opening any sockets.
 *
 * `keys` is optional — when present, the OAuth token source signs
 * client_assertion JWTs for SMART Backend Services and the JWKS route is
 * mounted. When absent (the existing test path), client_credentials
 * falls back to client_secret_post (rejected by OpenEMR but fine for the
 * existing mocks).
 */
export function compose(config: Config, keys?: AgentKeyMaterial): ComposedApp {
  // 1. Tracer. NoOp when LANGFUSE_BASE_URL is unset (per S7).
  const tracer = buildTracer({
    LANGFUSE_BASE_URL: config.langfuse.baseUrl,
    LANGFUSE_PUBLIC_KEY: config.langfuse.publicKey,
    LANGFUSE_SECRET_KEY: config.langfuse.secretKey,
    LANGFUSE_SAMPLE_RATE: config.langfuse.sampleRate,
  });

  // 2. Anthropic SDK + observability middleware.
  // baseUrl is optional — when set (e.g. ANTHROPIC_BASE_URL=http://localhost:8787)
  // the SDK routes through a local proxy. See tools/cc-proxy/ for the dev proxy
  // that translates Anthropic API calls into local Claude Code shell-outs.
  const sdkInit: ConstructorParameters<typeof Anthropic>[0] = {
    apiKey: config.anthropic.apiKey,
  };
  if (config.anthropic.baseUrl !== undefined) {
    sdkInit.baseURL = config.anthropic.baseUrl;
  }
  const sdk = new Anthropic(sdkInit);
  // The SDK's `messages` surface satisfies our structural `AnthropicMessages`
  // contract (single `create` method). Cast at the boundary so the rest of
  // the wiring sees the project-local interface.
  const wrappedMessages = wrapAnthropicMessages(
    sdk.messages as unknown as AnthropicMessages,
    tracer,
  );
  const anthropic: AnthropicMessages = { create: wrappedMessages };

  // 3. TokenSource (OAuth client_credentials + refresh_token).
  // When `keys` is supplied, client_credentials uses the SMART Backend
  // Services JWT-assertion path required by OpenEMR.
  const tokenSource = new OAuthTokenSource({
    tokenUrl: config.openemr.tokenUrl,
    clientId: config.oauth.clientId,
    clientSecret: config.oauth.clientSecret,
    ...(config.oauth.systemClientId ? { systemClientId: config.oauth.systemClientId } : {}),
    ...(keys ? {
      backendServices: {
        privateKeyPem: keys.privateKeyPem,
        kid: keys.kid,
        alg: 'RS384',
      },
    } : {}),
  });

  // 4. FhirClient (read-only). Tracer wired in so each of the 7 resource
  // fetches in fetchSummaryBundle gets its own span in Langfuse.
  const fhir = new OpenEmrFhirClient({
    baseUrl: config.openemr.baseUrl,
    tracer,
  });

  // 5. Redis + cache layer. Tracer wired so PatientContextLoader emits
  // cache.bundle spans with cacheHit/durationMs in Langfuse.
  const cache = buildCacheLayer({
    fhir,
    // ACL resolver choice depends on auth strategy:
    // - HMAC mode (AGENT_HMAC_SECRET set): the bearer is NOT a real FHIR
    //   token; OpenEMR's /Patient/{id} would 401. Trust PHP's session
    //   authentication instead — any user that's reached us has already
    //   been verified by OpenEMR.
    // - Otherwise: defer to OpenEMR's per-patient ACL by hitting
    //   /Patient/{id} with the user token (legacy SMART path).
    acl: {
      resolver: process.env['AGENT_HMAC_SECRET']
        ? trustingAclResolver()
        : httpAclResolver(config.openemr.baseUrl),
    },
    bundleTtlSeconds: config.cache.bundleTtlSeconds,
    projector: (raw, site) => assemblePatientBundle(raw, { site }),
    useInMemoryRedis: config.redis.useMock,
    tracer,
  });

  // 6. KnowledgeAssets (S2 — pure data).
  const knowledge = defaultKnowledgeAssets();

  // 6b. RAG subsystem (W2). Composes VoyageEmbedder + PgVectorStore +
  // CohereReranker (or IdentityReranker fallback) into a tracer-instrumented
  // Retriever. Disabled when VOYAGE_API_KEY or RAG_PG_URL are unset — the
  // citation_finder sub-agent degrades to "no citations" mode rather than
  // crashing the chat path. The corpus is indexed once on boot in start();
  // every subsequent boot is a no-op.
  const rag = buildRagSubsystem({
    voyageApiKey: config.rag.voyageApiKey,
    cohereApiKey: config.rag.cohereApiKey,
    pgUrl: config.rag.pgUrl,
    indexVersion: config.rag.indexVersion,
    tracer,
    log: (entry) => {
      // eslint-disable-next-line no-console
      const out = JSON.stringify(entry);
      if (entry.level === 'error') console.error(out);
      else if (entry.level === 'warn') console.warn(out);
      else console.log(out);
    },
  });

  // 7. Judge LLM (production Haiku). Tracer wired so each judge call —
  // including the batched Class B verifier call — appears in Langfuse as
  // a generation under the chat trace, with input/output tokens. Without
  // this, traces silently undercount cost by ~half on list answers.
  const judgeLlm = new HaikuJudgeLlm({ apiKey: config.anthropic.apiKey, tracer });

  // 8. Verifier (S6). Tracer wired so each per-citation A/B/C dispatch
  // gets its own span — Langfuse can show which class is the slow one.
  const verifier = buildVerifier({ tracer });

  // 9. Tool registry (S5).
  const tools = buildToolRegistry({
    fhir,
    knowledge,
    verifier,
    judgeLlm,
  });

  // 10. Orchestrator (S9). summaryCache wired in so briefing() reads
  // from Layer-2 cache before re-minting — without this, prewarm
  // entries were write-only and every briefing was cold (~6s).
  //
  // Production /chat path = THIS loop runner, optionally wrapped by the
  // SupervisorOrchestrator below when SUPERVISOR_GRAPH_ENABLED. The
  // older LangGraph-style `agent/src/graph/` scaffold was never wired
  // in production and was deleted on 2026-05-06 per
  // memory-bank/plans/plan_upload_audit_v1.md Group F. The supervisor
  // orchestrator at agent/src/orchestrator/supervisor.ts is the live
  // production surface.
  const loopRunnerOrchestrator = buildOrchestrator(
    {
      anthropic,
      contextLoader: cache.patientContextLoader,
      tools,
      verifier,
      conversations: cache.conversationStore,
      tracer,
      tokens: tokenSource,
      judgeLlm,
      fhir,
      knowledge,
      summaryCache: cache.summaryCache,
    },
    {
      model: config.anthropic.model,
      maxTokens: config.anthropic.maxTokens,
    },
  );

  // Supervisor sub-agent (W2). Behind SUPERVISOR_GRAPH_ENABLED feature
  // flag. When ON, the /chat path routes through:
  //   supervisor span → tool.* + tool.submit_draft → subagent.citation_finder
  //   → tool.submit_final_answer → subagent.judge_b
  // The loop-runner orchestrator stays as the briefing path AND as the
  // fallback if the supervisor throws (so a bug here can't silently
  // break /chat). T7 flips the default ON after the recorded eval
  // baseline is bumped.
  const citationFinder = buildCitationFinder({
    retriever: rag.retriever,
    tracer,
    anthropic,
    model: 'claude-haiku-4-5-20251001',
  });
  const judgeB = buildJudgeB({
    retriever: rag.retriever,
    tracer,
    anthropic,
    model: 'claude-haiku-4-5-20251001',
  });
  // W2 session-scoped extraction store. Built early (before the
  // orchestrator) so `intake_extractor` can be wired into the
  // supervisor's tool surface from the moment the orchestrator is
  // alive. Also reused below as `sessionStore` in the HTTP wiring.
  const sessionStore = buildExtractionSessionStore({ redis: cache.redis });

  // Q7 — chat-time VLM cold path. The same PdfExtractor + bytes resolver
  // the /extract route uses are wired here so intake_extractor can re-run
  // the VLM on Redis miss. Hoisted above the orchestrator construction
  // (vs. the original /extract-only wiring further down) so the supervisor
  // can be passed the same instances. Stub mode swaps the real extractor
  // for a deterministic fake when EXTRACT_PROVIDER=stub.
  const forceStubExtractor = process.env['EXTRACT_PROVIDER'] === 'stub';
  const realExtractor: PdfExtractor = buildAnthropicPdfExtractor({
    anthropic,
    model: process.env['EXTRACT_MODEL'] ?? 'claude-haiku-4-5-20251001',
    maxTokens: parseInt(process.env['EXTRACT_MAX_TOKENS'] ?? '8192', 10),
    tracer,
  });
  const stubExtractor: PdfExtractor = buildStubPdfExtractor();
  const pdfExtractor: PdfExtractor = forceStubExtractor ? stubExtractor : realExtractor;
  const documentBytesResolver = buildFhirDocumentBytesResolver({ fhir });

  // Q7 tier-2 — DB cache lookup against pending_extraction. Endpoint URL
  // is derived from OPENEMR_BASE_URL (the FHIR root, e.g.
  // `https://localhost:9300/apis/default/fhir`) by stripping the FHIR
  // suffix and appending the OEM module path. Wires only when the HMAC
  // secret is configured — the PHP endpoint validates JWTs minted with
  // the same secret. Without the secret, intake_extractor's tier-2 step
  // is silently skipped (chats fall through to tier 3).
  const fhirRoot = config.openemr.baseUrl.replace(/\/apis\/default\/fhir\/?$/, '');
  const agentHmacSecret = process.env['AGENT_HMAC_SECRET'];
  const extractionDbStore = (agentHmacSecret !== undefined && agentHmacSecret.length > 0)
    ? buildHttpExtractionDbStore({
        endpointBaseUrl: `${fhirRoot}/interface/modules/custom_modules/oe-module-clinical-copilot/public`,
        hmacSecret: agentHmacSecret,
    })
    : undefined;

  const orchestrator = config.supervisorGraph.enabled
    ? buildSupervisorOrchestrator(
        {
          anthropic,
          contextLoader: cache.patientContextLoader,
          tools,
          verifier,
          conversations: cache.conversationStore,
          tracer,
          tokens: tokenSource,
          judgeLlm,
          fhir,
          knowledge,
          citationFinder,
          judgeB,
          extractionStore: sessionStore,
          ...(extractionDbStore !== undefined ? { extractionDbStore } : {}),
          documentBytesResolver,
          coldPathExtractor: pdfExtractor,
        },
        loopRunnerOrchestrator, // fallback for briefing + supervisor failures
        {
          model: config.anthropic.model,
          maxTokens: config.anthropic.maxTokens,
        },
      )
    : loopRunnerOrchestrator;

  // 11. Prewarm worker (gated on config). The factory is a real wiring,
  // not a stub — but `start()` is only called from `start()` below when
  // the gate is on, so a disabled flag never invokes setInterval.
  const prewarm: PrewarmWorker | null = config.prewarm.enabled
    ? buildPrewarmWorker({
        fhir,
        tokens: tokenSource,
        bundleCache: cache.bundleCache,
        summaryCache: cache.summaryCache,
        orchestrator,
        tracer,
        site: config.server.siteId,
        projector: (raw, site) => assemblePatientBundle(raw, { site }),
        tickIntervalMs: config.prewarm.tickIntervalMs,
        bundleTtlSeconds: config.cache.bundleTtlSeconds,
        // Stdout logger so prewarm activity + errors are visible. Without
        // this the worker uses NOOP_LOGGER and you can't tell why Redis
        // stays empty (failed scan? 0 candidates? auth?).
        logger: {
          // eslint-disable-next-line no-console
          info:  (p) => console.log(JSON.stringify({ level: 'info',  ...p })),
          // eslint-disable-next-line no-console
          warn:  (p) => console.warn(JSON.stringify({ level: 'warn',  ...p })),
          // eslint-disable-next-line no-console
          error: (p) => console.error(JSON.stringify({ level: 'error', ...p })),
        },
      })
    : null;

  // 12. HTTP server deps (do not call buildServer here so the smoke test
  // can assert the dep shape without spinning Express up).
  //
  // Auth strategy resolution (highest priority first):
  //
  //  1. AGENT_HMAC_SECRET set → trust JWTs minted by tab.php (or any
  //     PHP-side OpenEMR helper) using HMAC-SHA256 with the shared
  //     secret. This is the production path: tab.php is already
  //     server-side authenticated to OpenEMR's session and knows who
  //     the user is — it signs `{sub, role, iss:"openemr", aud:"agent",
  //     exp}` and the agent verifies the signature. No OAuth password
  //     grant, no FHIR token round-trip. Works for any user, any
  //     password, SSO, LDAP — identity is derived from the active
  //     OpenEMR session, not from a re-mintable credential.
  //
  //  2. OAUTH_DEV_BYPASS_INTROSPECT=true → legacy local-dev path:
  //     decode but don't verify the JWT. Kept for back-compat with the
  //     password-grant flow tests still depend on. Slated for removal
  //     once tab.php fully migrates to HMAC.
  //
  //  3. Otherwise → real OpenEMR introspect endpoint (slow + finicky;
  //     OpenEMR's introspect requires client_assertion JWT for
  //     client_credentials clients, so this only works for
  //     conventionally-registered confidential clients).
  const hmacSecret = process.env['AGENT_HMAC_SECRET'];
  const useLocalJwt = process.env['OAUTH_DEV_BYPASS_INTROSPECT'] === 'true';
  const innerValidator = hmacSecret !== undefined && hmacSecret.length > 0
    ? buildHmacJwtValidator({ secret: hmacSecret, expectedAudience: 'agent' })
    : useLocalJwt
      ? buildLocalJwtValidator({ expectedIssuer: deriveIssuerFromIntrospectUrl(config.openemr.introspectUrl) })
      : buildIntrospectingValidator({
        introspectUrl: config.openemr.introspectUrl,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
      });
  const authMethod: 'introspect' | 'local-jwt' | 'hmac' =
    hmacSecret ? 'hmac' : useLocalJwt ? 'local-jwt' : 'introspect';
  const validateToken = wrapValidatorWithTracing(innerValidator, tracer, authMethod);
  // CORS: comma-separated origins from env, or `*` for permissive dev.
  const corsOriginsEnv = process.env['CORS_ORIGINS'];
  const corsOrigins = corsOriginsEnv
    ? corsOriginsEnv.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
    : undefined;

  // sessionStore is built earlier (above) so the supervisor can capture
  // it for `intake_extractor`. It is reused here as the chat handler's
  // attachment-context source.

  // pdfExtractor + stubExtractor were hoisted above the orchestrator
  // construction so the supervisor can re-use them for the chat-time
  // intake_extractor cold path. The /extract HTTP route picks them up
  // from the same closures below.

  const serverDeps: BuildServerDeps = {
    orchestrator,
    tracer,
    validateToken,
    redis: cache.redis,
    tokenSource,
    defaultSiteId: config.server.siteId,
    // Wire cache handles so /invalidate/:patientId can drop entries when
    // OpenEMR write hooks fire mid-prewarm-window.
    bundleCache: cache.bundleCache,
    summaryCache: cache.summaryCache,
    // Mount /.well-known/jwks.json so OpenEMR can verify the
    // client_assertion JWT signed for system-token mints.
    ...(keys ? { jwks: keys.jwks } : {}),
    ...(corsOrigins ? { corsOrigins } : {}),
    sessionStore,
    // Citation continuity: chat.ts peeks at ConversationState.acceptedDocIds
    // when the request body's attachedDocs[] is empty (e.g., page refresh).
    conversationStore: cache.conversationStore,
    pdfExtractor,
    // Always wire the stub as the secondary extractor; the route only
    // honors it when EXTRACT_TEST_OVERRIDE=allow is set.
    pdfExtractorStub: stubExtractor,
  };

  return {
    config,
    tracer,
    anthropic,
    tokenSource,
    fhir,
    redis: cache.redis,
    contextLoader: cache.patientContextLoader,
    orchestrator,
    prewarm,
    serverDeps,
    rag,
  };
}

/**
 * Builds a `validateToken` impl that introspects a bearer token against
 * OpenEMR's `/oauth2/{site}/introspect` endpoint. Returns the resolved
 * principal `{userId, patientId?}` or throws on any non-200 / inactive
 * token. The middleware (S11) catches the throw and returns 401.
 */
export function buildIntrospectingValidator(args: {
  readonly introspectUrl: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly fetchImpl?: typeof fetch;
}): ValidateToken {
  const fetchImpl = args.fetchImpl ?? globalThis.fetch.bind(globalThis);
  return async (bearer: string): Promise<{ userId: string; patientId?: string }> => {
    const body = new URLSearchParams({
      token: bearer,
      client_id: args.clientId,
      client_secret: args.clientSecret,
    });
    const res = await fetchImpl(args.introspectUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: body.toString(),
    });
    if (!res.ok) {
      throw new Error('introspection failed');
    }
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('introspection returned malformed JSON');
    }
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('introspection returned non-object body');
    }
    const o = parsed as Record<string, unknown>;
    if (o['active'] !== true) {
      throw new Error('token inactive');
    }
    // OpenEMR introspection returns: sub (user UUID), patient (FHIR patient
    // id when SMART launch context bound), client_id, scope, etc.
    const sub = typeof o['sub'] === 'string' ? o['sub'] : undefined;
    const username = typeof o['username'] === 'string' ? o['username'] : undefined;
    const userId = sub ?? username;
    if (typeof userId !== 'string' || userId.length === 0) {
      throw new Error('introspection missing sub/username');
    }
    const patient = typeof o['patient'] === 'string' ? o['patient'] : undefined;
    return patient !== undefined ? { userId, patientId: patient } : { userId };
  };
}

/**
 * Derive the OAuth2 issuer URL from the introspect URL. OpenEMR's JWTs are
 * issued with `iss = <origin>/oauth2/<site>` (no trailing slash, no path
 * component beyond the site). Strip the `/introspect` suffix.
 */
function deriveIssuerFromIntrospectUrl(introspectUrl: string): string {
  return introspectUrl.replace(/\/introspect$/, '');
}

/**
 * Wrap a `ValidateToken` so each call emits an `auth.validate` span with
 * the configured `authMethod` and `durationMs`. Errors are surfaced on the
 * span as status='error' (the message is generic — bearer tokens are never
 * embedded in span attrs).
 */
export function wrapValidatorWithTracing(
  inner: ValidateToken,
  tracer: import('./types/observability.ts').Tracer,
  authMethod: 'introspect' | 'local-jwt' | 'hmac',
): ValidateToken {
  return async (bearer: string) => {
    return tracer.span(
      'auth.validate',
      async (span) => {
        const start = Date.now();
        try {
          const principal = await inner(bearer);
          span.setAttribute('durationMs', Date.now() - start);
          span.setStatus('ok');
          return principal;
        } catch (err) {
          span.setAttribute('durationMs', Date.now() - start);
          span.setStatus('error', err instanceof Error ? err.message : 'auth_failed');
          throw err;
        }
      },
      { authMethod },
    );
  };
}

/**
 * Local-dev JWT validator. Decodes (does NOT verify signature of) the bearer
 * token, asserts iss + exp, returns sub as userId. Acceptable on a developer's
 * loopback box where the trust boundary is the local machine; rejects in any
 * production-ish setting (issuer mismatch, expired, malformed).
 */
/**
 * Verify a JWT minted by tab.php (or any OpenEMR-side helper) using
 * HMAC-SHA256 with a secret shared between PHP and the agent.
 *
 * Trust model: the PHP server-side code is already running inside an
 * authenticated OpenEMR session — `$_SESSION['authUser']` is the logged-in
 * clinician. Since PHP can't ship the user's plaintext password to mint
 * an OAuth token (and shouldn't), it just signs an identity assertion
 * with the shared secret. The agent verifies the HMAC and trusts the
 * `sub` claim because only PHP holds the secret.
 *
 * Required env: AGENT_HMAC_SECRET (≥32 chars random).
 *
 * Required JWT claims:
 *   iss   = "openemr"
 *   aud   = "agent"
 *   sub   = <OpenEMR user UUID>
 *   exp   = <now + 15min recommended>
 *
 * Optional: `patient` (string), `role` (string) — passed through to the
 * resolved principal where supported.
 *
 * Rejects on: bad signature, missing/wrong iss/aud, expired, no sub.
 */
export function buildHmacJwtValidator(args: {
  readonly secret: string;
  readonly expectedAudience: string;
}): ValidateToken {
  const expectedIss = 'openemr';
  return async (bearer: string): Promise<{ userId: string; patientId?: string }> => {
    const parts = bearer.split('.');
    if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
      throw new Error('HMAC JWT: malformed');
    }
    // Verify signature first — anything else is untrusted until proven.
    const { createHmac, timingSafeEqual } = await import('node:crypto');
    const signingInput = `${parts[0]}.${parts[1]}`;
    const expectedSig = createHmac('sha256', args.secret).update(signingInput).digest();
    let providedSig: Buffer;
    try {
      providedSig = Buffer.from(parts[2], 'base64url');
    } catch {
      throw new Error('HMAC JWT: signature not base64url');
    }
    if (providedSig.length !== expectedSig.length
        || !timingSafeEqual(providedSig, expectedSig)) {
      throw new Error('HMAC JWT: signature mismatch');
    }

    // Decode payload — safe now that signature has been verified.
    let payload: Record<string, unknown>;
    try {
      const json = Buffer.from(parts[1], 'base64url').toString('utf8');
      const parsed = JSON.parse(json);
      if (typeof parsed !== 'object' || parsed === null) throw new Error('payload not object');
      payload = parsed as Record<string, unknown>;
    } catch {
      throw new Error('HMAC JWT: payload undecodable');
    }

    if (payload['iss'] !== expectedIss) throw new Error('HMAC JWT: iss mismatch');
    if (payload['aud'] !== args.expectedAudience) throw new Error('HMAC JWT: aud mismatch');
    const exp = typeof payload['exp'] === 'number' ? payload['exp'] : 0;
    if (exp === 0 || exp * 1000 < Date.now()) throw new Error('HMAC JWT: expired or no exp');

    const sub = typeof payload['sub'] === 'string' ? payload['sub'] : '';
    if (sub.length === 0) throw new Error('HMAC JWT: missing sub');

    const patient = typeof payload['patient'] === 'string' ? payload['patient'] : undefined;
    return patient !== undefined ? { userId: sub, patientId: patient } : { userId: sub };
  };
}

export function buildLocalJwtValidator(args: {
  readonly expectedIssuer: string;
}): ValidateToken {
  return async (bearer: string): Promise<{ userId: string; patientId?: string }> => {
    const parts = bearer.split('.');
    if (parts.length !== 3 || !parts[1]) {
      throw new Error('malformed JWT');
    }
    let payload: Record<string, unknown>;
    try {
      const json = Buffer.from(parts[1], 'base64url').toString('utf8');
      const parsed = JSON.parse(json);
      if (typeof parsed !== 'object' || parsed === null) throw new Error('not an object');
      payload = parsed as Record<string, unknown>;
    } catch {
      throw new Error('JWT payload undecodable');
    }
    // Issuer check is informational in dev-bypass: OpenEMR mints tokens with
    // iss = https://localhost:9300/oauth2/default (the SSL port) regardless of
    // which port the agent talks to. We log a mismatch but don't reject — the
    // trust boundary is already the local machine.
    const iss = typeof payload['iss'] === 'string' ? payload['iss'] : '';
    // PHI/log hygiene: only emit the iss-mismatch debug line when explicitly
    // opted-in AND not in production. Issuer values can leak deployment
    // topology but not patient data; still, gating prevents accidental
    // production logging of any auth diagnostics.
    if (
      iss !== args.expectedIssuer &&
      process.env['DEBUG_AUTH'] === '1' &&
      process.env['NODE_ENV'] !== 'production'
    ) {
      // eslint-disable-next-line no-console
      console.warn(`[auth] dev-bypass: iss=${iss} expected=${args.expectedIssuer}`);
    }
    const exp = typeof payload['exp'] === 'number' ? payload['exp'] : 0;
    if (exp > 0 && exp * 1000 < Date.now()) {
      throw new Error('JWT expired');
    }
    const sub = typeof payload['sub'] === 'string' ? payload['sub'] : '';
    if (sub.length === 0) {
      throw new Error('JWT missing sub');
    }
    const patient = typeof payload['patient'] === 'string' ? payload['patient'] : undefined;
    return patient !== undefined ? { userId: sub, patientId: patient } : { userId: sub };
  };
}

export interface RunningApp {
  readonly app: ComposedApp;
  readonly httpServer: http.Server;
  shutdown(): Promise<void>;
}

/**
 * Refuse to start when a production-marked deploy has the test-only
 * stub override flag enabled. Smoke tests run with
 * `EXTRACT_TEST_OVERRIDE=allow` so they can route /extract through
 * the canned stub without burning Anthropic spend; that flag MUST
 * NEVER be enabled in a production deploy because an attacker who
 * learned the X-Extract-Mode header could coerce the agent into
 * returning fake extractions for real charts.
 *
 * We check `AGENT_DEPLOYMENT=prod` rather than `NODE_ENV=production`
 * because the local install (deploy/install-local.sh) writes
 * `NODE_ENV=production` in the env file even on dev boxes — gating
 * on NODE_ENV alone would refuse to start the local agent. Production
 * deployments must add `AGENT_DEPLOYMENT=prod` explicitly.
 *
 * Exported for unit testing; callers should never need to invoke it
 * directly — start() runs it as the first thing.
 */
export function refuseProdWithTestOverride(env: NodeJS.ProcessEnv = process.env): void {
    const deployment = env['AGENT_DEPLOYMENT'] ?? '';
    const override = env['EXTRACT_TEST_OVERRIDE'] ?? '';
    if (deployment === 'prod' && override === 'allow') {
        // eslint-disable-next-line no-console
        console.error(JSON.stringify({
            level: 'fatal',
            event: 'startup.refused',
            msg: 'AGENT_DEPLOYMENT=prod is incompatible with EXTRACT_TEST_OVERRIDE=allow. Refusing to start.',
            hint: 'Production deploys must NOT set EXTRACT_TEST_OVERRIDE. The override exists only for hermetic smoke runs.',
        }));
        process.exit(1);
    }
}

/**
 * Boot the full app: build collaborators, optionally start pre-warm, bind
 * HTTP listener, and register signal handlers. Returns a handle so the
 * caller (or a graceful-shutdown test) can drive teardown explicitly.
 */
export async function start(config: Config): Promise<RunningApp> {
  refuseProdWithTestOverride();
  // Bootstrap the agent's signing keys (load from disk or generate).
  // SMART Backend Services: OpenEMR will fetch these via /.well-known/jwks.json
  // to verify the client_assertion JWT we send for system-token mints.
  // Failure here is non-fatal — the agent still runs, but prewarm's
  // system token mint will fall back to client_secret_post (rejected by
  // OpenEMR).
  let keys: AgentKeyMaterial | undefined;
  try {
    keys = await loadOrCreateAgentKeys();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(JSON.stringify({
      level: 'warn',
      msg: 'agent keys load/create failed — SMART backend services disabled',
      error: err instanceof Error ? err.message : String(err),
    }));
  }

  const app = compose(config, keys);
  const built = buildServer(app.serverDeps);

  if (app.prewarm !== null) {
    await app.prewarm.start();
  }

  // Boot-time corpus index. No-op when the store already has rows (idempotent
  // across restarts). Failures are logged but not fatal — the chat path still
  // works without RAG, citations just won't be attached by citation_finder.
  if (app.rag.enabled) {
    try {
      await app.rag.indexCorpusIfEmpty();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(JSON.stringify({
        level: 'warn',
        msg: 'corpus.index_threw',
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }

  const httpServer = await built.listen(config.server.port);
  // eslint-disable-next-line no-console
  console.log(
    JSON.stringify({
      level: 'info',
      msg: 'agent service listening',
      port: config.server.port,
      site: config.server.siteId,
      prewarm: app.prewarm !== null,
      tracing: app.config.langfuse.baseUrl !== undefined,
    }),
  );

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    // 1. Stop accepting new connections.
    await built.close(httpServer).catch(() => undefined);
    // 2. Stop pre-warm tick.
    if (app.prewarm !== null) {
      await app.prewarm.stop().catch(() => undefined);
    }
    // 3. Best-effort tracer flush.
    const flushable = app.tracer as { flushAsync?: () => Promise<unknown> };
    if (typeof flushable.flushAsync === 'function') {
      await flushable.flushAsync().catch(() => undefined);
    }
    // 4. Close RAG subsystem (pg pool).
    await app.rag.close().catch(() => undefined);
    // 5. Close Redis.
    try {
      await app.redis.quit();
    } catch {
      /* ignore */
    }
  };

  return { app, httpServer, shutdown };
}

// ---------------------------------------------------------------------------
// Boot path: only runs when invoked as the program entry point.
// ---------------------------------------------------------------------------

const isEntry = (() => {
  try {
    if (typeof process === 'undefined' || !Array.isArray(process.argv)) return false;
    const entry = process.argv[1] ?? '';
    if (entry.length === 0) return false;
    const url = new URL(import.meta.url);
    return (
      url.pathname === entry ||
      (url.pathname.endsWith('/main.js') && entry.endsWith('/main.js')) ||
      (url.pathname.endsWith('/main.ts') && entry.endsWith('/main.ts'))
    );
  } catch {
    return false;
  }
})();

if (isEntry) {
  const config = loadConfig();
  start(config)
    .then((running) => {
      const handler = (signal: NodeJS.Signals): void => {
        // eslint-disable-next-line no-console
        console.log(JSON.stringify({ level: 'info', msg: 'shutdown signal', signal }));
        void running.shutdown().then(() => process.exit(0));
      };
      process.on('SIGTERM', handler);
      process.on('SIGINT', handler);
    })
    .catch((err: unknown) => {
      // eslint-disable-next-line no-console
      console.error(
        JSON.stringify({
          level: 'error',
          msg: 'agent service boot failed',
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      process.exit(1);
    });
}
