/**
 * Tracing middleware — wraps every request in a `Tracer.startSpan(...)` and
 * attaches `{userId, patientId, route}` attributes. The span ends on
 * response `finish` (success) or `close` (client disconnect). Errors set
 * status `'error'` with the message; the message is PHI-scrubbed by the
 * S7 Langfuse tracer's attribute writer.
 *
 * @package   AgentForge
 */

import type { NextFunction, Request, Response } from 'express';

import type { Span, Tracer } from '../../types/observability.ts';

export interface TracingDeps {
  tracer: Tracer;
}

interface RequestWithSpan extends Request {
  /** Set by this middleware; readable by error-handler middleware. */
  span?: Span;
}

declare module 'express-serve-static-core' {
  interface Request {
    span?: Span;
  }
}

/**
 * Build the tracing middleware. Mount AFTER auth so we can read the
 * resolved principal off `req.locals.auth`.
 */
export function buildTracingMiddleware(deps: TracingDeps) {
  return function tracingMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    const route = req.originalUrl.split('?')[0] ?? req.path;
    const principal = req.locals?.auth;
    const attrs: Record<string, unknown> = {
      route,
      method: req.method,
    };
    if (principal !== undefined) {
      attrs['userId'] = principal.userId;
      if (principal.patientId !== undefined) {
        attrs['patientId'] = principal.patientId;
      }
    }

    const span = deps.tracer.startSpan(`http ${req.method} ${route}`, attrs);
    (req as RequestWithSpan).span = span;

    let ended = false;
    const finish = (status: 'ok' | 'error', message?: string): void => {
      if (ended) return;
      ended = true;
      try {
        if (status === 'error') {
          span.setStatus('error', message);
        } else {
          span.setStatus('ok');
        }
      } finally {
        span.end();
      }
    };

    res.on('finish', () => {
      // Treat any 5xx as an error span; 4xx is a client problem, not an
      // internal error, so we leave status as `ok`.
      if (res.statusCode >= 500) {
        finish('error', `http_${res.statusCode}`);
      } else {
        finish('ok');
      }
    });
    res.on('close', () => {
      // Client disconnected before response finished. Mark as error so the
      // span status surfaces in observability.
      if (!res.writableEnded) {
        finish('error', 'client_disconnect');
      } else {
        finish('ok');
      }
    });

    next();
  };
}

/**
 * Read the per-request span. Returns `undefined` when tracing middleware
 * was not mounted — handlers should treat this as best-effort.
 */
export function currentRequestSpan(req: Request): Span | undefined {
  return (req as RequestWithSpan).span;
}
