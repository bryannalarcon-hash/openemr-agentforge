/**
 * `getToken()` indirection for the FHIR client.
 *
 * Picks between two backends at build time:
 *
 *   - **OAuth (default).** `lib/oauth.ts` — PKCE-backed user token,
 *     refreshed via sessionStorage refresh_token, mounted by Slice 4.
 *
 *   - **Dev relay.** `lib/dev-token.ts` — system-token relay against
 *     the agent's `/dev/fhir-token`, gated by
 *     `DEV_FHIR_TOKEN_MINT=allow` on the agent. Convenient for local
 *     UI iteration without the OAuth round-trip. Activate by setting
 *     `NEXT_PUBLIC_DASHBOARD_AUTH_MODE=dev` at build time.
 *
 * Production deploys MUST leave the env unset (or = `oauth`).
 *
 * @package   ModernDashboard
 */

import { getDevToken } from './dev-token';
import { getOauthToken, startLogin } from './oauth';

const MODE = process.env['NEXT_PUBLIC_DASHBOARD_AUTH_MODE'] ?? 'oauth';

export async function getToken(): Promise<string> {
    if (MODE === 'dev') return getDevToken();
    try {
        return await getOauthToken();
    } catch (err) {
        // No refresh token / refresh rejected → bounce the user back
        // through the OAuth flow. startLogin() redirects via
        // window.location.assign and never resolves; awaiting it gives
        // us a stable promise shape for the caller.
        if (typeof window !== 'undefined') {
            await startLogin();
            // Should not reach — startLogin assigns location. Throw to
            // unblock the caller's type contract.
            throw new Error('Redirecting to OAuth provider…');
        }
        throw err;
    }
}
