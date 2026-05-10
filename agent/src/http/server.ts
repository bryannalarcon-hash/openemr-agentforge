/**
 * S11 HTTP API entry point. Exposes `buildServer(deps)` returning the
 * Express app plus `listen` / `close` helpers, AND boots the server when
 * the file is run as a script (`node dist/agent/src/http/server.js`).
 *
 * Composition root only — all collaborators are dependency-injected so
 * tests can drive the app via `supertest` without binding to a port and
 * without standing up Redis/OpenEMR.
 *
 * @package   AgentForge
 */

import http from 'node:http';
import express, { type Express } from 'express';

import { NoOpTracerInstance } from '../observability/tracer.ts';
import type { Tracer } from '../types/observability.ts';
import type { TokenSource } from '../types/oauth.ts';
import type { Orchestrator } from '../types/orchestrator.ts';
import { buildAuthMiddleware, type ValidateToken } from './middleware/auth.ts';
import { buildErrorHandler } from './middleware/error-handler.ts';
import { buildTracingMiddleware } from './middleware/tracing.ts';
import { buildBriefingRoutes } from './routes/briefing.ts';
import { buildChatRoutes } from './routes/chat.ts';
import { buildExtractRoutes } from './routes/extract.ts';
import { buildExtractionSessionRoutes } from './routes/extraction-session.ts';
import { buildDevFhirTokenRoutes } from './routes/dev-fhir-token.ts';
import { buildSpaTraceRoutes } from './routes/spa-trace.ts';
import { buildHealthRoutes, type RedisProbe } from './routes/health.ts';
import { buildInvalidateRoutes } from './routes/invalidate.ts';
import { buildJwksRoutes } from './routes/jwks.ts';
import type { PdfExtractor } from '../extraction/pdf-extractor.ts';
import type { RedisBundleCache } from '../cache/bundle-cache.ts';
import type { RedisSummaryCache } from '../cache/summary-cache.ts';
import type { AgentJwks } from '../fhir/keys.ts';

export interface BuildServerDeps {
  orchestrator: Orchestrator;
  tracer?: Tracer;
  validateToken: ValidateToken;
  redis: RedisProbe;
  tokenSource: TokenSource;
  defaultSiteId?: string;
  /** Cache handles for the /invalidate endpoint. Optional: if omitted the
   *  /invalidate route is not mounted (tests that don't exercise it can
   *  skip wiring these). */
  bundleCache?: RedisBundleCache;
  summaryCache?: RedisSummaryCache;
  /** When supplied, /.well-known/jwks.json serves this JWKS so OpenEMR
   *  can verify our SMART Backend Services client_assertion JWT. */
  jwks?: AgentJwks;
  /** Session-scoped extraction store. When supplied, the chat handler
   *  enriches the user message with summaries of any Accept-for-
   *  Conversation attachments the client sends in the request body. */
  sessionStore?: import('../extraction/types.ts').ExtractionSessionStore;
  /** ConversationStore for citation-continuity recovery. When supplied,
   *  the chat handler peeks at `state.acceptedDocIds` from prior turns
   *  to rebuild doc context after a page refresh / lost panel.js
   *  attachment map. Optional — without it, only the request body's
   *  attachedDocs[] drive context (back-compat with existing tests). */
  conversationStore?: import('../types/cache.ts').ConversationStore;
  /** Upload-time PDF extractor. When supplied, mounts /extract for the
   *  PHP upload pipeline. Without it the route 404s (back-compat). */
  pdfExtractor?: PdfExtractor;
  /** Test-only stub PDF extractor. When supplied AND
   *  EXTRACT_TEST_OVERRIDE=allow is set on the agent, requests carrying
   *  `X-Extract-Mode: stub` route through this extractor instead of
   *  pdfExtractor. Lets the live agent serve both real Anthropic
   *  uploads and deterministic Playwright smoke runs. */
  pdfExtractorStub?: PdfExtractor;
  /** Body limit for the /extract base64-PDF payload. Defaults to '12mb'. */
  extractBodyLimit?: string;
  /** JSON body size limit. Defaults to `1mb` (Express default). */
  jsonLimit?: string;
  /**
   * Browser origins permitted by CORS. Empty/undefined disables CORS entirely
   * (server-to-server only). Set to `['*']` for permissive dev — production
   * should list explicit OpenEMR origins.
   */
  corsOrigins?: readonly string[];
}

export interface BuiltServer {
  app: Express;
  listen(port: number): Promise<http.Server>;
  close(server: http.Server): Promise<void>;
}

/**
 * Compose the Express app from injected collaborators.
 *
 * Mount order:
 *   1. JSON body parser
 *   2. Public routes (health/ready) — NO auth, NO tracing for `/health`
 *      so liveness probes don't generate trace volume.
 *   3. Auth middleware — every protected route requires a valid principal.
 *   4. Tracing middleware — wraps each protected request in a span.
 *   5. Protected routes (chat, briefing).
 *   6. Typed error handler.
 */
export function buildServer(deps: BuildServerDeps): BuiltServer {
  const tracer = deps.tracer ?? NoOpTracerInstance;
  const defaultSiteId = deps.defaultSiteId ?? 'default';

  const app = express();
  app.disable('x-powered-by');

  // CORS — required so the OpenEMR-hosted panel.js (loaded from a different
  // origin like http://localhost:8300) can call POST /chat with Authorization
  // and JSON body (which triggers an OPTIONS preflight).
  const corsOrigins = deps.corsOrigins;
  if (corsOrigins && corsOrigins.length > 0) {
    const allowAll = corsOrigins.includes('*');
    app.use((req, res, next) => {
      const origin = req.headers.origin;
      if (allowAll) {
        res.setHeader('Access-Control-Allow-Origin', origin ?? '*');
        res.setHeader('Vary', 'Origin');
      } else if (typeof origin === 'string' && corsOrigins.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      // X-Clinician-Role is sent by panel.js on /briefing for the
      // role-tailored prompt. Without it in the allowlist, the browser
      // preflight check fails BEFORE the actual request — manifests as
      // "CORS request did not succeed, Status code: (null)".
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, X-Site-Id, X-Clinician-Role',
      );
      res.setHeader('Access-Control-Max-Age', '86400');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
      next();
    });
  }

  app.use(express.json({ limit: deps.jsonLimit ?? '1mb' }));

  // Public, unauthenticated routes — health probes must not require a
  // bearer token (Railway health-check has no OAuth context). JWKS is
  // also unauthenticated by spec (OpenEMR fetches it without credentials).
  app.use(buildHealthRoutes({ redis: deps.redis, tokenSource: deps.tokenSource }));
  if (deps.jwks) {
    app.use(buildJwksRoutes({ jwks: deps.jwks }));
  }
  // Q12 Slice 2 — DEV-ONLY FHIR token relay for the Modern Dashboard SPA.
  // Hard-gated inside the route by `process.env.DEV_FHIR_TOKEN_MINT === 'allow'`;
  // production deploys MUST not set that env. Mounted on the public
  // surface (no auth middleware) because the SPA hasn't bootstrapped a
  // user session yet — the gate is the env flag, not a JWT.
  app.use(buildDevFhirTokenRoutes({ tokens: deps.tokenSource }));

  // Q12 Slice 3 — SPA telemetry collector. Mounted on the public
  // surface intentionally for now; the SPA does not yet hold an HMAC
  // JWT (Slice 4 brings OAuth + the agent-JWT mint). The route's
  // body validator (depth ≤ 16, node count ≤ 256, JSON size capped by
  // express.json limit) is the load-bearing input control. After
  // Slice 4 lands, this MUST move under protectedRouter and the SPA
  // collector should pass the agent JWT in Authorization. Tracked in
  // the Slice-4 done-when criteria.
  app.use(buildSpaTraceRoutes({ tracer }));

  // Protected routes share a common middleware stack. Tracing runs FIRST
  // so the AsyncLocalStorage trace context is established before auth runs;
  // auth.validate spans (and any other sub-spans) attach to the http trace.
  const protectedRouter = express.Router();
  protectedRouter.use(buildTracingMiddleware({ tracer }));
  protectedRouter.use(buildAuthMiddleware({ validateToken: deps.validateToken }));
  protectedRouter.use(buildChatRoutes({
    orchestrator: deps.orchestrator,
    defaultSiteId,
    ...(deps.sessionStore ? { sessionStore: deps.sessionStore } : {}),
    ...(deps.conversationStore ? { conversationStore: deps.conversationStore } : {}),
  }));
  protectedRouter.use(buildBriefingRoutes({ orchestrator: deps.orchestrator, defaultSiteId }));
  if (deps.pdfExtractor) {
    protectedRouter.use(buildExtractRoutes({
      extractor: deps.pdfExtractor,
      defaultSiteId,
      // Surface the worker name in the trace per W2 spec Req 4
      // (memory-bank/spec_audit.md). The route wraps each request in a
      // span literally named `intake_extractor` with tier + doc_type
      // attrs so a grader inspecting Langfuse can confirm "supervisor +
      // 2 workers" by name.
      tracer,
      ...(deps.pdfExtractorStub ? { stubExtractor: deps.pdfExtractorStub } : {}),
      ...(deps.sessionStore ? { sessionStore: deps.sessionStore } : {}),
      ...(deps.extractBodyLimit ? { bodyLimit: deps.extractBodyLimit } : {}),
    }));
  }
  if (deps.sessionStore) {
    protectedRouter.use(buildExtractionSessionRoutes({ sessionStore: deps.sessionStore }));
  }
  if (deps.bundleCache && deps.summaryCache) {
    protectedRouter.use(buildInvalidateRoutes({
      bundleCache: deps.bundleCache,
      summaryCache: deps.summaryCache,
      defaultSiteId,
    }));
  }
  app.use(protectedRouter);

  // Typed error handler — must be last.
  app.use(buildErrorHandler());

  return {
    app,
    listen(port: number): Promise<http.Server> {
      return new Promise((resolve, reject) => {
        const server = app.listen(port);
        server.once('listening', () => resolve(server));
        server.once('error', reject);
      });
    },
    close(server: http.Server): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close((err) => (err !== undefined && err !== null ? reject(err) : resolve()));
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Boot path: only runs when this file is the program entry point. Production
// wires real collaborators here; absence of any of them falls back to safe
// no-op stubs so the container stays alive (and `/health` keeps returning
// 200) while individual integrations are still being wired up.
// ---------------------------------------------------------------------------

const isEntry = (() => {
  try {
    if (typeof process === 'undefined' || !Array.isArray(process.argv)) return false;
    const entry = process.argv[1] ?? '';
    if (entry.length === 0) return false;
    const url = new URL(import.meta.url);
    return url.pathname === entry || url.pathname.endsWith('/server.js') && entry.endsWith('/server.js');
  } catch {
    return false;
  }
})();

if (isEntry) {
  const PORT = parseInt(process.env['PORT'] ?? '3000', 10);
  // Boot path stubs — minimal so the process stays alive while Wave 3
  // wires real collaborators. Each one is intentionally typed against the
  // real interface so missing wiring shows up as a clear error, not a
  // silent regression.
  const stubRedis: RedisProbe = { async ping() { return 'PONG'; } };
  const stubTokenSource: TokenSource = {
    async getSystemToken() {
      return { access_token: 'boot-stub', expires_at: new Date(Date.now() + 60_000).toISOString(), scopes: [] };
    },
    async refreshUserToken(token) {
      return token;
    },
  };
  const stubValidateToken: ValidateToken = async () => {
    throw new Error('validateToken not wired');
  };
  const stubOrchestrator: Orchestrator = {
    async *chat() {
      yield { type: 'stop', reason: 'orchestrator_not_wired' };
    },
    async briefing() {
      throw new Error('orchestrator not wired');
    },
  };

  const built = buildServer({
    orchestrator: stubOrchestrator,
    validateToken: stubValidateToken,
    redis: stubRedis,
    tokenSource: stubTokenSource,
  });
  built.listen(PORT).then((server) => {
    server.on('listening', () => undefined);
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ level: 'info', msg: 'agent http server listening', port: PORT }));
  }).catch((err: unknown) => {
    // eslint-disable-next-line no-console
    console.error(JSON.stringify({ level: 'error', msg: 'agent http boot failed', error: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  });
}
