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
import { normalizeFinalAnswerForWire } from '../../orchestrator/citation-wire.ts';
import type { ConversationStore } from '../../types/cache.ts';
import {
  appointmentId as makeAppointmentId,
  conversationId as makeConversationId,
  patientId as makePatientId,
  siteId as makeSiteId,
} from '../../types/ids.ts';
import { requirePrincipal } from '../middleware/auth.ts';
import { currentRequestSpan } from '../middleware/tracing.ts';
import type { ExtractionSessionStore } from '../../extraction/types.ts';

export interface ChatRoutesDeps {
  orchestrator: Orchestrator;
  defaultSiteId: string;
  /** Factory for conversation IDs when the client does not supply one. */
  newConversationId?: () => string;
  /** Session-scoped extraction store (Bug #10). When the chat carries a
   *  conversationId AND a list of attached doc ids, we read each doc's
   *  extraction from this store and inject a compact summary into the
   *  user message so the orchestrator's LLM has the doc context. */
  sessionStore?: ExtractionSessionStore;
  /**
   * W2 citation continuity: optional ConversationStore peek so we can
   * recover `acceptedDocIds` from prior turns when the client forgets to
   * resend `attachedDocs[]` (e.g., panel.js lost its in-memory map after
   * a page refresh). When omitted, only the request body's attachedDocs
   * drive context — back-compat with tests that mock no store.
   */
  conversationStore?: ConversationStore;
}

interface AttachedDocRef {
  documentId: string;
  docType?: string;
  /** Original uploaded filename (e.g. "p01-chen-lipid-panel.pdf"). Threaded
   *  by panel.js from review.js's postMessage payload so the citation chip
   *  rendered under the assistant bubble can show the user's filename
   *  instead of an internal locator. Plan §6 Group B Δ6. */
  name?: string;
}

interface ChatRequestBody {
  conversationId?: unknown;
  patientId?: unknown;
  appointmentId?: unknown;
  message?: unknown;
  /** Bug #10: client-side list of doc ids the user has attached for this
   *  conversation (Accept-for-Conversation outcomes). The chat handler
   *  reads each from the session-store and injects an extraction summary
   *  into the user message so the LLM has the doc context.
   *  Shape: [{ documentId: string, docType?: string }, ...] OR a list of
   *  bare document_id strings for backward compatibility. */
  attachedDocs?: unknown;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Union the request's attachedDocs[] with prior turns' acceptedDocIds
 * persisted in ConversationState, dedup'ing on documentId. Doc-type
 * metadata from the request body wins over the bare-id form recovered
 * from state.
 */
function mergeDocRefs(
  fromRequest: ReadonlyArray<AttachedDocRef>,
  priorIds: ReadonlyArray<string>,
): AttachedDocRef[] {
  const byId = new Map<string, AttachedDocRef>();
  for (const id of priorIds) {
    if (typeof id !== 'string' || id.length === 0) continue;
    byId.set(id, { documentId: id });
  }
  for (const ref of fromRequest) {
    byId.set(ref.documentId, ref); // request beats state on doc-type metadata
  }
  return [...byId.values()];
}

function parseAttachedDocs(value: unknown): AttachedDocRef[] {
  if (!Array.isArray(value)) return [];
  const out: AttachedDocRef[] = [];
  for (const v of value) {
    if (typeof v === 'string' && v.length > 0) {
      out.push({ documentId: v });
    } else if (v && typeof v === 'object' && 'documentId' in v) {
      const docId = (v as { documentId?: unknown }).documentId;
      const docType = (v as { docType?: unknown }).docType;
      const name = (v as { name?: unknown }).name;
      if (typeof docId === 'string' && docId.length > 0) {
        out.push({
          documentId: docId,
          ...(typeof docType === 'string' ? { docType } : {}),
          ...(typeof name === 'string' && name.length > 0 ? { name } : {}),
        });
      }
    }
  }
  return out;
}

/** Render a compact extraction summary for the LLM. Best-effort; aim is
 *  a few short lines per attached doc so the LLM knows facts about what
 *  the user attached. */
function summarizeExtraction(extraction: unknown): string {
  if (!extraction || typeof extraction !== 'object') return '';
  const ex = extraction as Record<string, unknown>;
  const lines: string[] = [];
  const fields = (ex.fields ?? null) as Array<Record<string, unknown>> | null;
  if (Array.isArray(fields) && fields.length > 0) {
    for (const f of fields) {
      const name = String(f.test_name ?? '').trim();
      const value = String(f.value ?? '').trim();
      const unit = String(f.unit ?? '').trim();
      const flag = String(f.abnormal_flag ?? '').trim();
      const date = String(f.collection_date ?? '').trim();
      if (!name) continue;
      lines.push(`${name}: ${value}${unit ? ' ' + unit : ''}${flag ? ` (${flag})` : ''}${date ? ` on ${date}` : ''}`);
    }
  }
  const meds = (ex.medications ?? null) as Array<Record<string, unknown>> | null;
  if (Array.isArray(meds) && meds.length > 0) {
    for (const m of meds) {
      const name = String(m.name ?? '').trim();
      const dose = String(m.dose ?? '').trim();
      const freq = String(m.frequency ?? '').trim();
      if (!name) continue;
      lines.push(`${name}${dose ? ' ' + dose : ''}${freq ? ' ' + freq : ''}`);
    }
  }
  const demo = (ex.demographics ?? null) as Record<string, unknown> | null;
  if (demo && typeof demo === 'object') {
    const name = String(demo.name ?? '').trim();
    const dob = String(demo.dob ?? '').trim();
    if (name) lines.push(`Patient: ${name}${dob ? ` (DOB ${dob})` : ''}`);
    const cc = String(ex.chief_concern ?? '').trim();
    if (cc) lines.push(`Chief concern: ${cc}`);
  }
  return lines.slice(0, 20).join('\n');
}

async function buildAttachmentContext(
  store: ExtractionSessionStore,
  convId: string,
  attachedDocs: AttachedDocRef[],
): Promise<string> {
  if (attachedDocs.length === 0) return '';
  const blocks: string[] = [];
  for (const ref of attachedDocs) {
    try {
      const result = await store.get({ conversationId: convId, documentId: ref.documentId });
      if (!result) continue;
      const summary = summarizeExtraction(result.data);
      if (!summary) continue;
      // The doc-citation contract: when the LLM references any fact from
      // this attached doc, it MUST emit a citation with
      //   resource_type='DocumentReference', resource_id=<this id>,
      //   source_type='document', plus quote_or_value=<the verbatim value>.
      // Without this guidance the LLM either drops citations entirely or
      // tries to cite an internal FHIR resource that doesn't exist —
      // either way the answer ships without a source-of-truth chip.
      // The filename header is included so citation_finder (downstream)
      // can pluck it from the conversation's attached-docs context and
      // populate `source_doc_name` on every document citation. Without
      // it, the chip falls back to the internal locator. Plan §6 Group B Δ6.
      const filenameLine = ref.name ? `Document filename: ${ref.name}\n` : '';
      blocks.push(
        `Document attached to this conversation (${result.docType}, id ${ref.documentId}):\n`
          + filenameLine
          + `${summary}\n`
          + `When you reference any fact from this document, cite it via submit_final_answer with `
          + `resource_type='DocumentReference', resource_id='${ref.documentId}', `
          + `source_type='document', and quote_or_value=<the literal value or short verbatim quote>. `
          + (ref.name
            ? `Set source_doc_name='${ref.name}' on the citation so the user-facing chip displays the uploaded filename. `
            : '')
          + `Apply this on EVERY turn (not just the first) — the user expects the citation chip to keep `
          + `pointing back to this attached document for follow-up questions about it.`,
      );
    } catch {
      // best-effort — never break chat over a session-store hiccup
    }
  }
  return blocks.join('\n\n');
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

    // Bug #10 + W2 citation continuity: enrich the user message with
    // summaries of any Accept-for-Conversation attachments. We union TWO
    // sources of doc ids:
    //
    //   1. body.attachedDocs[] — what panel.js sent on this turn (drives
    //      turn 1 right after accept_session, while the in-memory map is
    //      still populated).
    //
    //   2. state.acceptedDocIds — what we persisted on prior turns. This
    //      is the recovery path: page refresh, panel.js attachment-map
    //      drop, or any other client-side state loss. Without this,
    //      follow-up turns silently lose the citation chain.
    //
    // The union is what we both (a) build context from and (b) thread
    // into orchestrator.chat() so the orchestrator persists the merged
    // list back. Bounded by buildAttachmentContext's per-doc cost; the
    // orchestrator caps the persisted list separately.
    const requestAttachedDocs = parseAttachedDocs(body.attachedDocs);
    let priorAcceptedDocIds: string[] = [];
    if (deps.conversationStore) {
      try {
        const existing = await deps.conversationStore.get(convId);
        if (existing?.acceptedDocIds && Array.isArray(existing.acceptedDocIds)) {
          priorAcceptedDocIds = existing.acceptedDocIds.filter(
            (id): id is string => typeof id === 'string' && id.length > 0,
          );
        }
      } catch {
        // best-effort — never break chat over a store hiccup
      }
    }
    const attachedDocs: AttachedDocRef[] = mergeDocRefs(requestAttachedDocs, priorAcceptedDocIds);
    let userMessageForOrchestrator: string = body.message;
    if (deps.sessionStore && attachedDocs.length > 0) {
      const ctx = await buildAttachmentContext(deps.sessionStore, String(convId), attachedDocs);
      if (ctx.length > 0) {
        userMessageForOrchestrator = `${ctx}\n\n--- User question ---\n${body.message}`;
      }
    }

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
      // W2 spec Req 5 (memory-bank/spec_audit.md): the wire shape of
      // the citation must carry `source_id` (alias === resourceId) and
      // FHIR-citation extension fields (page_or_section /
      // field_or_chunk_id / quote_or_value). Normalize at the
      // serialization boundary so in-process consumers (verifier,
      // citation_finder, panel.js's resourceId-keyed citation modal)
      // are unaffected.
      const wireEvent = event.type === 'final'
        ? { ...event, answer: normalizeFinalAnswerForWire(event.answer) }
        : event;
      const ok = res.write(`data: ${JSON.stringify(wireEvent)}\n\n`);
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
        userMessage: userMessageForOrchestrator,
        ...(attachedDocs.length > 0
          ? {
              attachedDocIds: attachedDocs.map((d) => d.documentId),
              attachedDocs: attachedDocs.map((d) => ({
                documentId: d.documentId,
                ...(d.docType ? { docType: d.docType } : {}),
                ...(d.name ? { name: d.name } : {}),
              })),
            }
          : {}),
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
