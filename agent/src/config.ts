/**
 * loadConfig() — single source of env truth for the production composition
 * root (src/main.ts). Hand-rolled (no zod dep) to match the lean S1 style.
 *
 * Hard-required (production):
 *   OPENEMR_BASE_URL    — FHIR base, e.g. https://localhost:9300/apis/default/fhir
 *   OAUTH_CLIENT_ID
 *   OAUTH_CLIENT_SECRET
 *   ANTHROPIC_API_KEY
 *
 * Optional (sensible defaults):
 *   REDIS_URL            (default: redis://localhost:6379)
 *   LANGFUSE_BASE_URL    (when unset → NoOp tracer per S7)
 *   LANGFUSE_PUBLIC_KEY
 *   LANGFUSE_SECRET_KEY
 *   PORT                 (default: 3000)
 *   SITE_ID              (default: default)
 *   PREWARM_ENABLED      (default: true)
 *   PREWARM_TICK_MS      (default: 60000)
 *   ANTHROPIC_MODEL      (default: claude-haiku-4-5-20251001)
 *   ANTHROPIC_MAX_TOKENS (default: 4096)
 *   BUNDLE_TTL_SECONDS   (default: 600)
 *
 * `loadConfig({ allowMissingForTests: true })` skips the hard-required
 * checks and substitutes safe placeholders so the composition smoke test
 * can wire every dependency without leaking real credentials into CI.
 *
 * @package   AgentForge
 */

import { siteId as makeSiteId, type SiteId } from './types/ids.ts';

export interface Config {
  readonly openemr: {
    readonly baseUrl: string;
    readonly tokenUrl: string;
    readonly introspectUrl: string;
  };
  readonly oauth: {
    readonly clientId: string;
    readonly clientSecret: string;
    /** Distinct OAuth client used for SMART Backend Services (system tokens).
     *  Falls back to clientId — but that path is rejected by OpenEMR. */
    readonly systemClientId: string | undefined;
  };
  readonly redis: {
    readonly url: string;
    readonly useMock: boolean;
  };
  readonly anthropic: {
    readonly apiKey: string;
    readonly model: string;
    readonly maxTokens: number;
    readonly baseUrl: string | undefined;
  };
  readonly langfuse: {
    readonly baseUrl: string | undefined;
    readonly publicKey: string | undefined;
    readonly secretKey: string | undefined;
    /**
     * Per-trace sample rate, 0..1. 1.0 keeps every trace; 0.15 keeps
     * ~15% (uniform random per trace). Default 1.0 — set lower in
     * environments where Langfuse ingest cost is the bottleneck.
     */
    readonly sampleRate: number;
  };
  readonly server: {
    readonly port: number;
    readonly siteId: SiteId;
  };
  readonly prewarm: {
    readonly enabled: boolean;
    readonly tickIntervalMs: number;
  };
  readonly cache: {
    readonly bundleTtlSeconds: number;
  };
  readonly rag: {
    /** Voyage embedder API key. When unset, the RAG subsystem is disabled. */
    readonly voyageApiKey: string | undefined;
    /** Cohere reranker key. Optional — IdentityReranker is the fallback. */
    readonly cohereApiKey: string | undefined;
    /** pgvector connection string. When unset, the RAG subsystem is disabled. */
    readonly pgUrl: string | undefined;
    /** Informational tag stored on indexed chunks; bumping it does NOT
     *  auto-trigger re-embed — run agent/scripts/rag-build.ts for that. */
    readonly indexVersion: string;
  };
  readonly supervisorGraph: {
    /** SUPERVISOR_GRAPH_ENABLED=1 routes /chat through the supervisor +
     *  citation_finder + judge_b sub-agents instead of the loop runner.
     *  Default off until the recorded eval baseline is bumped (T7). */
    readonly enabled: boolean;
  };
}

export interface LoadConfigOptions {
  /** Override the env source. Defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Skip the hard-required checks (composition smoke test). */
  readonly allowMissingForTests?: boolean;
}

export class ConfigError extends Error {
  public override readonly name = 'ConfigError';
  constructor(message: string) {
    super(message);
  }
}

const PLACEHOLDER = 'placeholder-for-tests';

function readString(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  defaultValue: string | undefined,
  required: boolean,
  allowMissing: boolean,
): string {
  const raw = env[key];
  if (typeof raw === 'string' && raw.length > 0) return raw;
  if (defaultValue !== undefined) return defaultValue;
  if (!required) return '';
  if (allowMissing) return PLACEHOLDER;
  throw new ConfigError(`Missing required env var: ${key}`);
}

function readOptional(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const raw = env[key];
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function readInt(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  defaultValue: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw === '') return defaultValue;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new ConfigError(`Env var ${key} must be a positive integer (got "${raw}")`);
  }
  return n;
}

function readBool(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  defaultValue: boolean,
): boolean {
  const raw = env[key];
  if (raw === undefined || raw === '') return defaultValue;
  const v = raw.toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes' || v === 'on') return true;
  if (v === 'false' || v === '0' || v === 'no' || v === 'off') return false;
  throw new ConfigError(`Env var ${key} must be a boolean (got "${raw}")`);
}

/**
 * Derive the OAuth2 token + introspect URLs from the FHIR base URL.
 * OpenEMR places them at:
 *   {origin}/oauth2/{site}/token
 *   {origin}/oauth2/{site}/introspect
 * We assume the FHIR base ends in `.../apis/{site}/fhir` and lift the
 * site segment from there.
 */
function deriveOAuthUrls(fhirBaseUrl: string): { tokenUrl: string; introspectUrl: string } {
  const url = new URL(fhirBaseUrl);
  const segments = url.pathname.split('/').filter((s) => s.length > 0);
  // Expect segments like ['apis', '{site}', 'fhir']
  let site = 'default';
  const apisIdx = segments.indexOf('apis');
  if (apisIdx !== -1 && apisIdx + 1 < segments.length) {
    const candidate = segments[apisIdx + 1];
    if (typeof candidate === 'string' && candidate.length > 0) {
      site = candidate;
    }
  }
  const origin = `${url.protocol}//${url.host}`;
  return {
    tokenUrl: `${origin}/oauth2/${site}/token`,
    introspectUrl: `${origin}/oauth2/${site}/introspect`,
  };
}

export function loadConfig(options: LoadConfigOptions = {}): Config {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  const allowMissing = options.allowMissingForTests === true;

  const baseUrl = readString(env, 'OPENEMR_BASE_URL', undefined, true, allowMissing);
  const clientId = readString(env, 'OAUTH_CLIENT_ID', undefined, true, allowMissing);
  const clientSecret = readString(env, 'OAUTH_CLIENT_SECRET', undefined, true, allowMissing);
  const systemClientId = readOptional(env, 'OAUTH_SYSTEM_CLIENT_ID');
  const apiKey = readString(env, 'ANTHROPIC_API_KEY', undefined, true, allowMissing);

  // Use a placeholder URL for derive when tests skip required vars.
  const safeBaseUrl =
    baseUrl === PLACEHOLDER ? 'https://placeholder.local/apis/default/fhir' : baseUrl;
  const { tokenUrl, introspectUrl } = deriveOAuthUrls(safeBaseUrl);

  const redisUrl = readString(env, 'REDIS_URL', 'redis://localhost:6379', false, allowMissing);
  const useMockRedis = readBool(env, 'REDIS_USE_MOCK', false);

  const langfuseBaseUrl = readOptional(env, 'LANGFUSE_BASE_URL');
  const langfusePublicKey = readOptional(env, 'LANGFUSE_PUBLIC_KEY');
  const langfuseSecretKey = readOptional(env, 'LANGFUSE_SECRET_KEY');
  const langfuseSampleRateRaw = readOptional(env, 'LANGFUSE_SAMPLE_RATE') ?? '1.0';
  const langfuseSampleRate = (() => {
    const n = Number.parseFloat(langfuseSampleRateRaw);
    if (!Number.isFinite(n) || n < 0 || n > 1) {
      throw new ConfigError(`LANGFUSE_SAMPLE_RATE must be a number in [0, 1], got: ${langfuseSampleRateRaw}`);
    }
    return n;
  })();

  const port = readInt(env, 'PORT', 3000);
  const siteRaw = readString(env, 'SITE_ID', 'default', false, allowMissing);
  let site: SiteId;
  try {
    site = makeSiteId(siteRaw);
  } catch (err) {
    throw new ConfigError(
      `SITE_ID rejected by id parser: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const prewarmEnabled = readBool(env, 'PREWARM_ENABLED', true);
  const prewarmTickMs = readInt(env, 'PREWARM_TICK_MS', 60_000);

  const model = readString(env, 'ANTHROPIC_MODEL', 'claude-haiku-4-5-20251001', false, allowMissing);
  const maxTokens = readInt(env, 'ANTHROPIC_MAX_TOKENS', 4096);
  const anthropicBaseUrl = readOptional(env, 'ANTHROPIC_BASE_URL');
  const bundleTtl = readInt(env, 'BUNDLE_TTL_SECONDS', 600);

  const voyageApiKey = readOptional(env, 'VOYAGE_API_KEY');
  const cohereApiKey = readOptional(env, 'COHERE_API_KEY');
  const ragPgUrl = readOptional(env, 'RAG_PG_URL');
  const ragIndexVersion = readString(env, 'RAG_INDEX_VERSION', 'v1', false, allowMissing);
  // T7: default ON. The supervisor sub-agent is the production /chat
  // path. Set SUPERVISOR_GRAPH_ENABLED=0 (or =false) to fall back to the
  // loop-runner orchestrator — kept as a break-glass for one release
  // cycle after the supervisor lands.
  const supervisorGraphEnabled = readBool(env, 'SUPERVISOR_GRAPH_ENABLED', true);

  return {
    openemr: { baseUrl: safeBaseUrl, tokenUrl, introspectUrl },
    oauth: { clientId, clientSecret, systemClientId },
    redis: { url: redisUrl, useMock: useMockRedis },
    anthropic: { apiKey, model, maxTokens, baseUrl: anthropicBaseUrl },
    langfuse: {
      baseUrl: langfuseBaseUrl,
      publicKey: langfusePublicKey,
      secretKey: langfuseSecretKey,
      sampleRate: langfuseSampleRate,
    },
    server: { port, siteId: site },
    prewarm: { enabled: prewarmEnabled, tickIntervalMs: prewarmTickMs },
    cache: { bundleTtlSeconds: bundleTtl },
    rag: {
      voyageApiKey,
      cohereApiKey,
      pgUrl: ragPgUrl,
      indexVersion: ragIndexVersion,
    },
    supervisorGraph: { enabled: supervisorGraphEnabled },
  };
}
