/**
 * `POST /chat` — Server-Sent Events stream of `OrchestratorEvent`s.
 *
 * Framing: each event becomes `data: ${JSON.stringify(event)}\n\n`. The
 * stream terminates on the orchestrator's `final` or `stop` event, or when
 * the orchestrator's iterable runs dry (defensive). On client disconnect,
 * the request-scoped `AbortController` is fired so the orchestrator can
 * cancel any in-flight tool calls / LLM streams.
 *
 * Errors before the stream starts (validation, ACL deny) flow through the
 * typed error-handler middleware. Errors mid-stream are surfaced as a
 * synthetic `{type: 'stop', reason: 'error'}` event so the client always
 * sees a clean terminator (the HTTP status is already committed at that
 * point — we cannot retroactively switch to 403).
 *
 * @package   AgentForge
 */

import { Router, type NextFunction, type Request, type Response } from 'express';

import { ForbiddenError, NotFoundError, UpstreamError } from '../../types/errors.ts';
import type { Orchestrator, OrchestratorEvent } from '../../types/orchestrator.ts';
import {
  appointmentId as makeAppointmentId,
  conversationId as makeConversationId,
  patientId as makePatientId,
  siteId as makeSiteId,
} from '../../types/ids.ts';
import { requirePrincipal } from '../middleware/auth.ts';
import { currentRequestSpan } from '../middleware/tracing.ts';

export interface ChatRoutesDeps {
  orchestrator: Orchestrator;
  defaultSiteId: string;
  /** Factory for conversation IDs when the client does not supply one. */
  newConversationId?: () => string;
}

interface ChatRequestBody {
  conversationId?: unknown;
  patientId?: unknown;
  appointmentId?: unknown;
  message?: unknown;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function buildChatRoutes(deps: ChatRoutesDeps): Router {
  const router = Router();
  const newConversationId = deps.newConversationId ?? (() => `conv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

  router.post('/chat', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    // Wall-clock at request entry — used to record TTFT (time-to-first-token)
    // on the span when the first orchestrator event is written to the SSE
    // stream. This is the most useful chat-UX latency metric: it covers
    // ACL check + orchestrator boot + first LLM byte.
    const requestStartedAt = Date.now();
    let firstEventWritten = false;
    let eventCount = 0;
    const requestSpan = currentRequestSpan(req);

    const body = (req.body ?? {}) as ChatRequestBody;
    if (!isNonEmptyString(body.patientId)) {
      next(new NotFoundError('patientId is required'));
      return;
    }
    if (!isNonEmptyString(body.message)) {
      res.status(400).json({ error: 'message_required' });
      return;
    }

    let pid;
    let apptId;
    let convId;
    let site;
    try {
      pid = makePatientId(body.patientId);
      apptId = isNonEmptyString(body.appointmentId) ? makeAppointmentId(body.appointmentId) : undefined;
      convId = isNonEmptyString(body.conversationId)
        ? makeConversationId(body.conversationId)
        : makeConversationId(newConversationId());
      site = makeSiteId(req.header('X-Site-Id') ?? deps.defaultSiteId);
    } catch {
      // Parse failure on a branded ID — surface as 400 (the body is
      // syntactically valid JSON but semantically invalid).
      res.status(400).json({ error: 'invalid_id' });
      return;
    }

    const principal = requirePrincipal(req);
    const token = req.locals?.token ?? '';

    // Wire up cancellation. We expose an AbortController so the
    // orchestrator can stop any in-flight work the moment the client
    // disconnects. The current Orchestrator interface does not yet accept
    // a signal — Wave 3 wiring extends it. For now the controller drives
    // the iterator-return path below.
    const controller = new AbortController();
    let clientDisconnected = false;
    const onClose = (): void => {
      if (!res.writableEnded) {
        clientDisconnected = true;
        controller.abort();
      }
    };
    // Touch `controller.signal` once so the binding is observably used and
    // the orchestrator can subscribe via dependency-injected adapters in
    // Wave 3 without needing a signature change here.
    void controller.signal;
    // Listen on BOTH req and res for close — Express's body parser
    // consumes the request stream so `req.on('close')` may fire only after
    // the response stream closes; `res.on('close')` is the canonical
    // signal for "client went away" once the response is in flight.
    req.on('close', onClose);
    res.on('close', onClose);

    // Tracks wall-time of the last bytes written to the response (real
     // event OR keep-alive comment). Drives the keep-alive interval below
     // so we only emit a heartbeat when the socket has actually been idle.
    let lastWriteAt = Date.now();

    const writeEvent = (event: OrchestratorEvent): boolean => {
      const ok = res.write(`data: ${JSON.stringify(event)}\n\n`);
      // Express types `Response.flush` on compression-enabled responses;
      // on stock Node it's not present, so we feature-detect.
      const maybeFlush = (res as unknown as { flush?: () => void }).flush;
      if (typeof maybeFlush === 'function') maybeFlush.call(res);
      eventCount++;
      lastWriteAt = Date.now();
      if (!firstEventWritten) {
        firstEventWritten = true;
        requestSpan?.setAttribute('ttftMs', Date.now() - requestStartedAt);
      }
      return ok;
    };

    // Pull the first event BEFORE committing SSE headers. ACL denials and
    // similar pre-stream errors throw either from `chat()` itself or from
    // the first `next()` of the iterable — peeking lets us still surface
    // a 403 status. After the first event is in hand we commit headers
    // and stream the rest as SSE.
    let iterator: AsyncIterator<OrchestratorEvent>;
    let firstEvent: OrchestratorEvent | undefined;
    try {
      const stream = deps.orchestrator.chat({
        conversationId: convId,
        userId: principal.userId,
        userToken: token,
        patientId: pid,
        siteId: site,
        ...(apptId !== undefined ? { appointmentId: apptId } : {}),
        userMessage: body.message,
      });
      iterator = stream[Symbol.asyncIterator]();
      const first = await iterator.next();
      if (first.done !== true) {
        firstEvent = first.value;
      }
    } catch (err) {
      req.off('close', onClose);
      res.off('close', onClose);
      next(err);
      return;
    }

    // Open the SSE stream now that we have a first event in hand.
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering when fronted.
    res.flushHeaders();

    // SSE keep-alive: emit a comment line every 10s if no real event has
    // been written. Without this, multi-LLM-round chats (LLM call + 6s
    // verifier + revision LLM call) go 10+s with no socket activity, and
    // intermediaries (browser fetch, OS, any tunneling proxy) treat the
    // connection as idle and close it. The client-disconnect path then
    // settles the http span ~145ms after the first SFA, while the
    // orchestrator continues running for several more seconds — producing
    // the http_dur << trace_latency mismatch (e.g. 12.6s vs 17.0s).
    //
    // Comment lines (`:` prefix) are spec'd to be ignored by SSE parsers,
    // so this is invisible to panel.js but keeps the socket warm.
    const keepAlive = setInterval(() => {
      if (res.writableEnded) return;
      if (Date.now() - lastWriteAt < 10_000) return;
      try {
        res.write(`: keepalive ${new Date().toISOString()}\n\n`);
        const maybeFlush = (res as unknown as { flush?: () => void }).flush;
        if (typeof maybeFlush === 'function') maybeFlush.call(res);
        lastWriteAt = Date.now();
      } catch {
        /* socket gone — interval will be cleared in finally */
      }
    }, 5_000);
    // Don't keep the Node event loop alive solely for the heartbeat.
    keepAlive.unref();

    try {
      if (firstEvent !== undefined) {
        writeEvent(firstEvent);
        if (firstEvent.type === 'final' || firstEvent.type === 'stop') {
          return;
        }
      }
      while (!clientDisconnected) {
        const next = await iterator.next();
        if (next.done === true) break;
        writeEvent(next.value);
        if (next.value.type === 'final' || next.value.type === 'stop') {
          break;
        }
      }
    } catch (err) {
      writeEvent({ type: 'stop', reason: describeError(err) });
    } finally {
      clearInterval(keepAlive);
      req.off('close', onClose);
      res.off('close', onClose);
      // ALWAYS call iterator.return() on exit. The orchestrator generator
      // has a try/finally that persists ConversationState; breaking out of
      // the for-await without returning leaves that finally pending and
      // the conversation never gets saved (so the next turn starts cold,
      // breaking multi-turn history).
      if (typeof iterator.return === 'function') {
        try {
          await iterator.return();
        } catch {
          /* swallow — best-effort cleanup */
        }
      }
      if (!res.writableEnded) {
        res.end();
      }
      requestSpan?.setAttribute('eventCount', eventCount);
    }
  });

  return router;
}

/**
 * Map an error to a stable, non-PHI reason string for the synthetic stop
 * event. We never echo the raw message — it could contain SQL fragments,
 * file paths, or patient identifiers.
 */
function describeError(err: unknown): string {
  if (err instanceof ForbiddenError) return 'forbidden';
  if (err instanceof NotFoundError) return 'not_found';
  if (err instanceof UpstreamError) return 'upstream_error';
  return 'error';
}
