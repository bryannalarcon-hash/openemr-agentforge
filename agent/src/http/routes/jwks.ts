/**
 * `GET /.well-known/jwks.json` — agent's public-key set.
 *
 * OpenEMR fetches this when the OAuth client is registered with
 * `jwks_uri=<agent>/.well-known/jwks.json` so it can verify the
 * `client_assertion` JWT we send for system-token mints (SMART Backend
 * Services flow).
 *
 * The response is a public JWKS — never includes the private key. Cached
 * for 5 minutes via Cache-Control because OpenEMR re-fetches before each
 * token mint and the keyset rotates infrequently.
 *
 * Mounted on the PUBLIC router (no bearer auth required) — JWKS endpoints
 * are unauthenticated by spec.
 *
 * @package   AgentForge
 */

import { Router, type Request, type Response } from 'express';

import type { AgentJwks } from '../../fhir/keys.ts';

export interface JwksRoutesDeps {
  /** Public JWKS for the agent's signing keys. */
  jwks: AgentJwks;
}

export function buildJwksRoutes(deps: JwksRoutesDeps): Router {
  const router = Router();

  router.get('/.well-known/jwks.json', (_req: Request, res: Response): void => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.status(200).json(deps.jwks);
  });

  return router;
}
