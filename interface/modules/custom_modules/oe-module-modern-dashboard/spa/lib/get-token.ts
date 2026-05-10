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
 * When a `tracer` is supplied, every mint or refresh emits an
 * `auth.token.<mode>` span with `outcome` = `cache_hit | mint | refresh
 * | login_redirect | error`. The agent walks the tree on the
 * `/spa-trace` flush so the auth layer is visible alongside the FHIR
 * calls in Langfuse.
 *
 * @package   ModernDashboard
 */

import { getDevToken } from './dev-token';
import { getOauthToken, startLogin } from './oauth';
import type { SpaTracer } from './spa-trace';

const MODE = process.env['NEXT_PUBLIC_DASHBOARD_AUTH_MODE'] ?? 'oauth';

export type GetToken = () => Promise<string>;

/**
 * Build a `getToken()` instance with optional tracing. Each call to
 * the returned function opens an `auth.token.<mode>` span and stamps
 * outcome attributes for Langfuse correlation.
 */
export function buildGetToken(tracer: SpaTracer | null): GetToken {
    return async function getTokenWithTracing(): Promise<string> {
        const span = tracer?.start(`auth.token.${MODE}`, { mode: MODE });
        const finish = (outcome: string, status?: number): void => {
            if (!span) return;
            span.setAttribute('outcome', outcome);
            if (typeof status === 'number') span.setAttribute('http_status', status);
            span.end();
        };
        try {
            if (MODE === 'dev') {
                const tok = await getDevToken();
                finish('mint');
                return tok;
            }
            const tok = await getOauthToken();
            finish('refresh');
            return tok;
        } catch (err) {
            // No refresh token / refresh rejected → bounce the user
            // back through the OAuth flow. We log the redirect outcome
            // as it gives the trace a clear "why no token here" signal.
            if (MODE !== 'dev' && typeof window !== 'undefined') {
                finish('login_redirect');
                await startLogin();
                throw new Error('Redirecting to OAuth provider…');
            }
            finish('error');
            throw err;
        }
    };
}

/**
 * Untraced default — preserved for callers that have not yet been
 * threaded through the SpaTracerProvider. New callers should pass
 * a tracer via `buildGetToken(tracer)`.
 */
export const getToken: GetToken = buildGetToken(null);
