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
 *
 * The request is wrapped in `tracer.trace(name, fn)` so it becomes a
 * Langfuse *trace* (not just a span). All sub-spans created during the
 * request — generations, tool calls, FHIR fetches, cache lookups, auth
 * validation, verifier classes — attach to this trace via the
 * AsyncLocalStorage context that `LangfuseTracer.trace()` establishes.
 *
 * Without this wrapping, every span becomes its own top-level trace and
 * the Langfuse waterfall is unreadable.
 */
export function buildTracingMiddleware(deps: TracingDeps) {
  return function tracingMiddleware(
    req: Request,
    res: Response,
    next: NextFunction,
  ): void {
    const route = req.originalUrl.split('?')[0] ?? req.path;
    // Tracing runs BEFORE auth so the principal isn't resolved yet — auth
    // middleware adds userId/patientId to req.span itself once it resolves.
    const attrs: Record<string, unknown> = {
      route,
      method: req.method,
    };

    // Run the rest of the request inside `tracer.trace()`. The fn returns
    // a Promise that only settles when the response closes, so the trace
    // remains open for the full request lifecycle. Errors thrown by
    // downstream middleware/handlers reach this fn via the response close
    // signal — they don't propagate as exceptions because Express handles
    // them via next(err) and our error middleware.
    void deps.tracer
      .trace(`http ${req.method} ${route}`, async (span) => {
        for (const [key, value] of Object.entries(attrs)) {
          span.setAttribute(key, value);
        }
        (req as RequestWithSpan).span = span;
        await new Promise<void>((resolve) => {
          let settled = false;
          const settle = (status: 'ok' | 'error', message?: string): void => {
            if (settled) return;
            settled = true;
            if (status === 'error') {
              span.setStatus('error', message);
            } else {
              span.setStatus('ok');
            }
            resolve();
          };
          res.on('finish', () => {
            if (res.statusCode >= 500) settle('error', `http_${res.statusCode}`);
            else settle('ok');
          });
          res.on('close', () => {
            if (!res.writableEnded) settle('error', 'client_disconnect');
            else settle('ok');
          });
          next();
        });
      })
      .catch(() => undefined);
  };
}

/**
 * Read the per-request span. Returns `undefined` when tracing middleware
 * was not mounted — handlers should treat this as best-effort.
 */
export function currentRequestSpan(req: Request): Span | undefined {
  return (req as RequestWithSpan).span;
}
