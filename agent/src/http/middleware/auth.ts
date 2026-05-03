/**
 * Auth middleware — extracts and validates the Bearer token from the
 * `Authorization` header. The validator is dependency-injected so production
 * code can introspect against OpenEMR while tests inject a stub.
 *
 * On success the resolved principal is stashed on `req.locals.auth` (a custom
 * namespace — we deliberately avoid `req.user` so we don't collide with the
 * `@types/express` surface or any future Express-side auth contract).
 *
 * @package   AgentForge
 */

import type { NextFunction, Request, Response } from 'express';

import type { PatientId, UserId } from '../../types/ids.ts';
import {
  patientId as makePatientId,
  userId as makeUserId,
} from '../../types/ids.ts';

/**
 * Resolved principal returned by a successful token validation. The
 * production `validateToken` introspects against OpenEMR; tests inject a
 * stub that returns canned principals (or throws to simulate failure).
 */
export interface ResolvedPrincipal {
  userId: UserId;
  patientId?: PatientId;
}

/**
 * Validator contract. Implementations must throw on invalid/expired tokens.
 * Returned IDs may be raw strings — the middleware re-parses them through
 * the typed constructors so the rest of the request handler sees brands.
 */
export type ValidateToken = (
  token: string,
) => Promise<{ userId: string; patientId?: string }>;

export interface AuthLocals {
  auth?: ResolvedPrincipal;
  /** Raw bearer token, made available to handlers that proxy to FHIR. */
  token?: string;
}

/**
 * Augment `Request` with our `locals` namespace. We avoid `req.user` to
 * keep clear of any Express-types collision with passport-style middleware.
 */
declare module 'express-serve-static-core' {
  interface Request {
    locals?: AuthLocals;
  }
}

const BEARER_PREFIX = 'Bearer ';

/**
 * Build the auth middleware. The validator is configurable so tests can
 * inject a deterministic stub.
 */
export function buildAuthMiddleware(deps: { validateToken: ValidateToken }) {
  return async function authMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const header = req.header('Authorization');
    if (header === undefined || header === null || header.length === 0) {
      res.status(401).json({ error: 'unauthorized', reason: 'missing_authorization_header' });
      return;
    }
    if (!header.startsWith(BEARER_PREFIX)) {
      res.status(401).json({ error: 'unauthorized', reason: 'invalid_authorization_scheme' });
      return;
    }
    const token = header.slice(BEARER_PREFIX.length).trim();
    if (token.length === 0) {
      res.status(401).json({ error: 'unauthorized', reason: 'empty_token' });
      return;
    }

    let principalRaw: { userId: string; patientId?: string };
    try {
      principalRaw = await deps.validateToken(token);
    } catch {
      // Validator threw — treat as 401. Do not leak the underlying message
      // (it may include upstream detail like "token expired at <ts>").
      res.status(401).json({ error: 'unauthorized', reason: 'invalid_token' });
      return;
    }

    let resolved: ResolvedPrincipal;
    try {
      resolved = principalRaw.patientId !== undefined
        ? { userId: makeUserId(principalRaw.userId), patientId: makePatientId(principalRaw.patientId) }
        : { userId: makeUserId(principalRaw.userId) };
    } catch {
      // Validator returned a malformed ID — still a 401 from the caller's
      // perspective (the token does not resolve to a valid principal).
      res.status(401).json({ error: 'unauthorized', reason: 'invalid_principal' });
      return;
    }

    req.locals = { ...(req.locals ?? {}), auth: resolved, token };

    // Attach principal IDs to the http span (set by tracing middleware
    // earlier in the chain). Span attributes pass through the PHI
    // scrubber's allowlist; userId / patientId are explicitly allowed.
    if (req.span !== undefined) {
      req.span.setAttribute('userId', resolved.userId);
      if (resolved.patientId !== undefined) {
        req.span.setAttribute('patientId', resolved.patientId);
      }
    }

    next();
  };
}

/**
 * Helper: read the resolved principal from a request. Throws if auth
 * middleware did not run — callers should mount auth before any handler
 * that needs the principal.
 */
export function requirePrincipal(req: Request): ResolvedPrincipal {
  const principal = req.locals?.auth;
  if (principal === undefined) {
    throw new Error('Auth middleware did not resolve a principal — check route wiring.');
  }
  return principal;
}
