/**
 * Slice-2 dev-token loader. Fetches a system-scoped FHIR token from
 * the agent's `/dev/fhir-token` endpoint (gated server-side on
 * `DEV_FHIR_TOKEN_MINT=allow`). Single-flight cached in memory; refetch
 * fires automatically once the cached token has < 60s remaining.
 *
 * **Slice-4 replaces this** with `lib/oauth.ts` — a real PKCE-backed
 * `getToken()` that mints user-scoped tokens via the OpenEMR OAuth
 * authorization-code flow. Until then, this is the seam that lets
 * Slice 2 prove the FHIR-fetch path works end-to-end without the
 * full OAuth dance.
 *
 * @package   ModernDashboard
 */

const REFRESH_LEAD_MS = 60_000;

interface CachedToken {
    accessToken: string;
    expiresAtMs: number;
}

interface InflightFetch {
    promise: Promise<CachedToken>;
}

let cached: CachedToken | null = null;
let inflight: InflightFetch | null = null;

/**
 * Resolve the agent's dev-token endpoint URL. Defaults to localhost:3000
 * but can be overridden at build time via NEXT_PUBLIC_AGENT_BASE_URL.
 * (Same env hook the Slice-3 telemetry collector will reuse.)
 */
function devTokenUrl(): string {
    // process.env.NEXT_PUBLIC_AGENT_BASE_URL is inlined by Next.js at
    // build time. When unset, fall back to the dev default.
    const base = process.env['NEXT_PUBLIC_AGENT_BASE_URL'] ?? 'http://localhost:3000';
    return `${base}/dev/fhir-token`;
}

async function fetchFresh(): Promise<CachedToken> {
    const res = await fetch(devTokenUrl(), {
        method: 'GET',
        headers: { accept: 'application/json' },
    });
    if (res.status === 404) {
        throw new Error(
            'dev-token endpoint disabled (DEV_FHIR_TOKEN_MINT not set on the agent). '
            + 'Restart the agent with DEV_FHIR_TOKEN_MINT=allow, or wait for Slice 4 OAuth.',
        );
    }
    if (!res.ok) {
        throw new Error(`dev-token endpoint returned HTTP ${res.status}`);
    }
    const body = (await res.json()) as { access_token?: unknown; expires_at?: unknown };
    if (typeof body.access_token !== 'string' || typeof body.expires_at !== 'string') {
        throw new Error('dev-token endpoint returned unexpected shape');
    }
    const expiresAtMs = Date.parse(body.expires_at);
    if (!Number.isFinite(expiresAtMs)) {
        throw new Error('dev-token endpoint returned non-parseable expires_at');
    }
    return { accessToken: body.access_token, expiresAtMs };
}

/**
 * `getToken()` for `lib/fhir-client.ts`. Returns a still-fresh cached
 * token when one exists; otherwise mints + caches. Concurrent callers
 * share a single in-flight fetch.
 */
export async function getDevToken(): Promise<string> {
    const now = Date.now();
    if (cached !== null && cached.expiresAtMs - now > REFRESH_LEAD_MS) {
        return cached.accessToken;
    }
    if (inflight === null) {
        inflight = {
            promise: fetchFresh().finally(() => {
                inflight = null;
            }),
        };
    }
    const fresh = await inflight.promise;
    cached = fresh;
    return fresh.accessToken;
}

/** Test seam — clear the cache so a smoke can re-mint between assertions. */
export function _resetDevTokenCacheForTests(): void {
    cached = null;
    inflight = null;
}
