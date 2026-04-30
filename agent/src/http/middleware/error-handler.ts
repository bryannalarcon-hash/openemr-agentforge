/**
 * Typed Express error handler. Maps shared error classes to HTTP statuses;
 * everything else collapses to a 500 with a generic message — never leaks
 * stack traces or upstream messages to the client.
 *
 * Mount LAST in the middleware chain.
 *
 * @package   AgentForge
 */

import type { ErrorRequestHandler, NextFunction, Request, Response } from 'express';

import {
  ForbiddenError,
  NotFoundError,
  UpstreamError,
} from '../../types/errors.ts';
import { currentRequestSpan } from './tracing.ts';

export interface ErrorBody {
  error: string;
}

/**
 * Build the error-handler middleware. Returns a typed Express error handler
 * (4-arity function). The function is intentionally kept synchronous — all
 * async work is done by the route handlers.
 */
export function buildErrorHandler(): ErrorRequestHandler {
  return function errorHandler(
    err: unknown,
    req: Request,
    res: Response,
    _next: NextFunction,
  ): void {
    // If the response is already streaming (e.g. SSE), we cannot change the
    // status code. Just terminate the response and surface the error on the
    // span.
    const span = currentRequestSpan(req);
    const message = err instanceof Error ? err.message : String(err);
    span?.setStatus('error', message);

    if (res.headersSent) {
      try {
        res.end();
      } catch {
        /* swallow — connection may already be closed */
      }
      return;
    }

    if (err instanceof ForbiddenError) {
      res.status(403).json({ error: 'forbidden' } satisfies ErrorBody);
      return;
    }
    if (err instanceof NotFoundError) {
      res.status(404).json({ error: 'not_found' } satisfies ErrorBody);
      return;
    }
    if (err instanceof UpstreamError) {
      res.status(502).json({ error: 'upstream_error' } satisfies ErrorBody);
      return;
    }

    res.status(500).json({ error: 'internal_error' } satisfies ErrorBody);
  };
}
