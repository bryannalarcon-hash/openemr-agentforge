/**
 * GET /dev/fhir-token — DEV-ONLY token relay for the Modern Dashboard SPA.
 *
 * Q12 Slice 2 needs a working FHIR token to render `<PatientHeader>`
 * end-to-end before the OAuth PKCE dance lands in Slice 4. Rather than
 * commit a baked-in token to the SPA bundle (`.env.local`-style hack),
 * the SPA fetches a fresh system-scoped token from this endpoint at
 * boot. The endpoint relays whatever the agent's existing
 * `OAuthTokenSource.getSystemToken()` produces — same scopes, same
 * client, same auth path the prewarm worker uses.
 *
 * Strict gating:
 *   - HARD requirement: process.env.DEV_FHIR_TOKEN_MINT === 'allow'.
 *     Anything else → 404. Production deploys must NOT set this env.
 *   - The route returns 404 (not 403) when disabled so an attacker
 *     scanning for dev endpoints can't fingerprint that the surface
 *     exists at all.
 *   - CORS-allowed origins are inherited from server.ts (the same
 *     allowlist /chat uses); the SPA's localhost:8300 origin is
 *     already on it.
 *
 * The token's scopes (system/Patient.read, system/Condition.read, ...)
 * give read access only — same as the prewarm worker's footprint.
 *
 * @package   AgentForge
 */

import { Router, type NextFunction, type Request, type Response } from 'express';

import type { TokenSource } from '../../types/oauth.ts';

export interface DevFhirTokenRoutesDeps {
    readonly tokens: TokenSource;
}

export function buildDevFhirTokenRoutes(deps: DevFhirTokenRoutesDeps): Router {
    const router = Router();

    router.get(
        '/dev/fhir-token',
        async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
            // Hard gate. The env is read on each request (vs. cached at
            // build) so a misconfiguration in production immediately
            // 404s without requiring a service restart.
            if (process.env['DEV_FHIR_TOKEN_MINT'] !== 'allow') {
                res.status(404).json({ status: 'error', error: 'not_found' });
                return;
            }

            try {
                const token = await deps.tokens.getSystemToken();
                res.status(200).json({
                    status: 'ok',
                    access_token: token.access_token,
                    // Echo the absolute expires_at (ISO string) so the SPA
                    // can decide when to re-fetch without parsing JWT.
                    expires_at: token.expires_at,
                });
            } catch (err) {
                next(err);
            }
        },
    );

    return router;
}
