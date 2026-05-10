/**
 * OAuth2 authorization-code + PKCE (S256) for the Modern Dashboard SPA.
 *
 * The SPA is a public client (no client_secret). It mints user-scoped
 * FHIR tokens via OpenEMR's `/oauth2/default/authorize` + `/oauth2/default/token`
 * endpoints. The code_verifier and refresh_token live in sessionStorage
 * (cleared when the tab closes); the access_token is held in memory only.
 *
 * Slice 4 replaces the Slice-2 dev-token relay (`getDevToken()`) with the
 * `getOauthToken()` callable below. Callers that previously did
 * `buildFhirClient({ getToken: getDevToken })` now do
 * `buildFhirClient({ getToken: getOauthToken })`.
 *
 * **Manual setup step (one-time per OpenEMR instance):**
 *
 *   1. POST a public client to `/oauth2/default/registration` with
 *      `application_type: "public"`, `redirect_uris` containing the
 *      SPA's `/auth/callback/` URL, scopes the SPA needs, and
 *      `token_endpoint_auth_method: "none"`.
 *   2. An admin enables the registration at
 *      `/interface/smart/register-app.php` (public registrations are
 *      pending by default).
 *   3. Set `NEXT_PUBLIC_OAUTH_CLIENT_ID` to the returned `client_id`
 *      in the SPA's build env.
 *
 * See `MODULE_README.md` (or the project root migration doc) for the
 * concrete curl payload.
 *
 * @package   ModernDashboard
 */

/**
 * SMART scopes for a *clinician*-facing dashboard. We use `user/*`
 * scopes (not `patient/*`) because the SPA is built for a clinician
 * looking across their patient panel — `patient/*` would constrain the
 * token to a single patient context decided at OAuth time, breaking
 * the cross-patient picker.
 *
 * OpenEMR's FHIR R4 server does not expose MedicationStatement (404
 * from the capability statement) and rejects MedicationStatement
 * scope variants as invalid_scope. The MedsCard projects active
 * prescriptions off MedicationRequest instead.
 *
 * Granular `.rs` is SMART v2.2.0; older OpenEMR versions accept
 * `.read`. We use `.read` here because OpenEMR 7.0.x's grant_type
 * lookup table treats `.rs` as unknown for some resources (CareTeam,
 * Encounter) — observed at registration time when patient/CareTeam.rs
 * was rejected. `.read` is supported uniformly.
 */
const SCOPES = [
    'openid',
    'fhirUser',
    'offline_access',
    'user/Patient.read',
    'user/AllergyIntolerance.read',
    'user/Condition.read',
    'user/MedicationRequest.read',
    'user/CareTeam.read',
    'user/Encounter.read',
    'user/Observation.read',
];

const REFRESH_LEAD_MS = 60_000;
const STORAGE_KEY_VERIFIER = 'mdash.pkce.verifier';
const STORAGE_KEY_STATE = 'mdash.pkce.state';
const STORAGE_KEY_RETURN_TO = 'mdash.pkce.returnTo';
const STORAGE_KEY_REFRESH = 'mdash.oauth.refresh';

interface OauthEndpoints {
    readonly authorize: string;
    readonly token: string;
    readonly aud: string;
}

/**
 * Resolve OAuth endpoints. OpenEMR's authorization server identifies
 * itself by the `site_addr_oath` global — typically `https://<host>:9300`
 * for local dev — so the `aud` claim and the authorize/token URLs MUST
 * point at that origin even when the SPA itself is served from a
 * different origin (`http://localhost:8300/.../public/`).
 *
 * `NEXT_PUBLIC_OAUTH_ORIGIN` lets a build pin the canonical OAuth
 * origin explicitly. When unset, we fall back to the SPA's own origin
 * (works for single-origin deploys where site_addr_oath was unified).
 */
function endpoints(): OauthEndpoints {
    if (typeof window === 'undefined') {
        return {
            authorize: 'https://localhost/oauth2/default/authorize',
            token: 'https://localhost/oauth2/default/token',
            aud: 'https://localhost/apis/default/fhir',
        };
    }
    const baked = process.env['NEXT_PUBLIC_OAUTH_ORIGIN'];
    const origin = baked && baked.length > 0 ? baked : window.location.origin;
    return {
        authorize: `${origin}/oauth2/default/authorize`,
        token: `${origin}/oauth2/default/token`,
        aud: `${origin}/apis/default/fhir`,
    };
}

const SPA_BASE_PATH = '/interface/modules/custom_modules/oe-module-modern-dashboard/public';

/** Path under the SPA where the OAuth provider redirects after consent. */
function redirectUri(): string {
    if (typeof window === 'undefined') return 'https://localhost/auth/callback/';
    return `${window.location.origin}${SPA_BASE_PATH}/auth/callback/`;
}

/**
 * Strip the basePath prefix from an absolute pathname so it can be
 * passed to Next.js's `router.replace(...)`, which prepends basePath
 * automatically. Stored on the round-trip through sessionStorage so
 * the post-callback navigation lands on the route the user originally
 * requested.
 */
function relativeToBasePath(pathAndSearch: string): string {
    if (pathAndSearch.startsWith(SPA_BASE_PATH)) {
        const rest = pathAndSearch.slice(SPA_BASE_PATH.length);
        return rest.length > 0 && rest.startsWith('/') ? rest : '/' + rest;
    }
    return pathAndSearch;
}

function clientId(): string {
    const id = process.env['NEXT_PUBLIC_OAUTH_CLIENT_ID'];
    if (typeof id !== 'string' || id.length === 0) {
        throw new Error(
            'NEXT_PUBLIC_OAUTH_CLIENT_ID not set. Register an OAuth client at '
                + '/oauth2/default/registration and rebuild the SPA with the env var set.',
        );
    }
    return id;
}

/**
 * Optional `client_secret` for OpenEMR clients registered with
 * `token_endpoint_auth_method: client_secret_post`. OpenEMR's dynamic
 * registration endpoint does not currently accept `none` as the auth
 * method, so the modern-dashboard registration uses `client_secret_post`
 * and ships the secret in the SPA bundle.
 *
 * The "secret" here is **not a security boundary**: PKCE (S256) is what
 * proves the redemption right to the auth code. Treat it as a public
 * client identifier the auth server happens to require. When OpenEMR
 * adds `none` support, this can be deleted and the token POST simply
 * drops the `client_secret` field.
 */
function clientSecret(): string | null {
    const s = process.env['NEXT_PUBLIC_OAUTH_CLIENT_SECRET'];
    return typeof s === 'string' && s.length > 0 ? s : null;
}

// ---------------------------------------------------------------------------
// PKCE primitives
// ---------------------------------------------------------------------------

function base64UrlEncode(bytes: Uint8Array): string {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomBase64Url(byteLength: number): string {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    return base64UrlEncode(bytes);
}

async function s256Challenge(verifier: string): Promise<string> {
    const data = new TextEncoder().encode(verifier);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return base64UrlEncode(new Uint8Array(digest));
}

// ---------------------------------------------------------------------------
// In-memory access-token cache
// ---------------------------------------------------------------------------

interface CachedAccess {
    accessToken: string;
    expiresAtMs: number;
}

let cached: CachedAccess | null = null;
let inflightRefresh: Promise<CachedAccess> | null = null;

function readRefreshToken(): string | null {
    if (typeof window === 'undefined') return null;
    return window.sessionStorage.getItem(STORAGE_KEY_REFRESH);
}

function writeRefreshToken(value: string | null): void {
    if (typeof window === 'undefined') return;
    if (value === null) window.sessionStorage.removeItem(STORAGE_KEY_REFRESH);
    else window.sessionStorage.setItem(STORAGE_KEY_REFRESH, value);
}

function hasFreshAccess(): boolean {
    return cached !== null && cached.expiresAtMs - Date.now() > REFRESH_LEAD_MS;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Kick off the PKCE authorize flow. Generates verifier + challenge,
 * stores verifier + state + return-to in sessionStorage, then redirects
 * the browser to the OpenEMR authorize endpoint.
 *
 * @param returnTo Path inside the SPA to navigate to after callback.
 *                 Default: current location.
 */
export async function startLogin(returnTo?: string): Promise<void> {
    if (typeof window === 'undefined') return;
    const verifier = randomBase64Url(32);
    const state = randomBase64Url(16);
    const challenge = await s256Challenge(verifier);
    const ep = endpoints();

    window.sessionStorage.setItem(STORAGE_KEY_VERIFIER, verifier);
    window.sessionStorage.setItem(STORAGE_KEY_STATE, state);
    // Store the post-callback navigation target *relative to the
    // basePath* — Next.js's router.replace() in the callback prepends
    // basePath itself, so a stored absolute pathname would
    // double-prefix and 404.
    const target = returnTo ?? (window.location.pathname + window.location.search);
    window.sessionStorage.setItem(STORAGE_KEY_RETURN_TO, relativeToBasePath(target));

    const params = new URLSearchParams({
        response_type: 'code',
        client_id: clientId(),
        redirect_uri: redirectUri(),
        scope: SCOPES.join(' '),
        state,
        aud: ep.aud,
        code_challenge: challenge,
        code_challenge_method: 'S256',
    });
    window.location.assign(`${ep.authorize}?${params.toString()}`);
}

/**
 * Complete the PKCE flow on the callback page. Reads ?code= + ?state=
 * from the URL, exchanges the code at the token endpoint, stores
 * access in memory + refresh in sessionStorage. Returns the path the
 * caller should navigate to next (the originally-attempted route).
 */
export async function completeLogin(): Promise<string> {
    if (typeof window === 'undefined') {
        throw new Error('completeLogin must run in the browser');
    }
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    const state = params.get('state');
    const error = params.get('error');
    if (error) {
        const desc = params.get('error_description') ?? '';
        throw new Error(`OAuth provider returned error: ${error} ${desc}`.trim());
    }
    if (code === null) throw new Error('OAuth callback missing ?code=');
    const expectedState = window.sessionStorage.getItem(STORAGE_KEY_STATE);
    if (expectedState === null || state !== expectedState) {
        throw new Error('OAuth callback state mismatch — possible CSRF, refusing to proceed.');
    }
    const verifier = window.sessionStorage.getItem(STORAGE_KEY_VERIFIER);
    if (verifier === null) {
        throw new Error('OAuth callback missing PKCE verifier — start the login again.');
    }
    const ep = endpoints();
    const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri(),
        client_id: clientId(),
        code_verifier: verifier,
    });
    const secret = clientSecret();
    if (secret !== null) body.set('client_secret', secret);
    const res = await fetch(ep.token, {
        method: 'POST',
        headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
        },
        body: body.toString(),
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`OAuth token exchange failed: HTTP ${res.status} ${text}`.trim());
    }
    const json = (await res.json()) as {
        access_token?: unknown;
        refresh_token?: unknown;
        expires_in?: unknown;
    };
    if (typeof json.access_token !== 'string' || typeof json.expires_in !== 'number') {
        throw new Error('OAuth token response missing access_token / expires_in');
    }
    cached = {
        accessToken: json.access_token,
        expiresAtMs: Date.now() + json.expires_in * 1000,
    };
    if (typeof json.refresh_token === 'string' && json.refresh_token.length > 0) {
        writeRefreshToken(json.refresh_token);
    }

    // PKCE one-shot values are no longer needed.
    window.sessionStorage.removeItem(STORAGE_KEY_VERIFIER);
    window.sessionStorage.removeItem(STORAGE_KEY_STATE);

    const returnTo = window.sessionStorage.getItem(STORAGE_KEY_RETURN_TO) ?? '/';
    window.sessionStorage.removeItem(STORAGE_KEY_RETURN_TO);
    return returnTo;
}

/**
 * Refresh the access token using the stored refresh_token. Single-flight:
 * concurrent callers share one in-flight POST.
 */
async function refreshAccess(): Promise<CachedAccess> {
    const refreshToken = readRefreshToken();
    if (refreshToken === null) {
        throw new Error('No refresh token in sessionStorage — re-authenticate.');
    }
    if (inflightRefresh !== null) return inflightRefresh;
    const ep = endpoints();
    inflightRefresh = (async () => {
        const body = new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: refreshToken,
            client_id: clientId(),
        });
        const secret = clientSecret();
        if (secret !== null) body.set('client_secret', secret);
        const res = await fetch(ep.token, {
            method: 'POST',
            headers: {
                'content-type': 'application/x-www-form-urlencoded',
                accept: 'application/json',
            },
            body: body.toString(),
        });
        if (!res.ok) {
            // Refresh failed — clear so the FHIR client surfaces an
            // unauthorized error and the UI prompts a fresh login.
            writeRefreshToken(null);
            cached = null;
            const text = await res.text().catch(() => '');
            throw new Error(`OAuth refresh failed: HTTP ${res.status} ${text}`.trim());
        }
        const json = (await res.json()) as {
            access_token?: unknown;
            refresh_token?: unknown;
            expires_in?: unknown;
        };
        if (typeof json.access_token !== 'string' || typeof json.expires_in !== 'number') {
            throw new Error('OAuth refresh response missing access_token / expires_in');
        }
        if (typeof json.refresh_token === 'string' && json.refresh_token.length > 0) {
            writeRefreshToken(json.refresh_token);
        }
        const fresh: CachedAccess = {
            accessToken: json.access_token,
            expiresAtMs: Date.now() + json.expires_in * 1000,
        };
        cached = fresh;
        return fresh;
    })().finally(() => {
        inflightRefresh = null;
    });
    return inflightRefresh;
}

/**
 * `getToken()` for `lib/fhir-client.ts`. Returns the cached access
 * token when fresh; otherwise refreshes via the stored refresh_token.
 * Throws if no refresh_token is present (caller redirects to startLogin).
 */
export async function getOauthToken(): Promise<string> {
    if (hasFreshAccess()) return cached!.accessToken;
    const fresh = await refreshAccess();
    return fresh.accessToken;
}

/** True iff the user has either a fresh access token or a refresh token. */
export function isAuthenticated(): boolean {
    return hasFreshAccess() || readRefreshToken() !== null;
}

/** Clear cached + persisted tokens. Forces a fresh login on next call. */
export function logout(): void {
    cached = null;
    writeRefreshToken(null);
}

/** Test seam — clear in-memory state between assertions. */
export function _resetOauthForTests(): void {
    cached = null;
    inflightRefresh = null;
}

/**
 * Test seam — return the cached access token (or null) so a smoke can
 * use the same Bearer token the SPA is using when probing FHIR for
 * ground-truth comparison. Read-only; does NOT mint new tokens.
 *
 * Exposed on `window.__mdashGetAccessToken` from the SpaTracerProvider
 * mount (alongside `window.__spaTracerFlush`). The browser is the
 * hostile party in this trust model — anything the SPA holds is
 * already accessible to any code running in the same context, so
 * publishing a getter changes nothing about the security boundary.
 */
export function _getCurrentTokenForTests(): string | null {
    return cached?.accessToken ?? null;
}
