/**
 * `POST /extract` — W2 document extraction endpoint.
 *
 * Called by:
 *   1. The OpenEMR PHP module (UploadController) after the file lands in
 *      the documents table. Path-based: agent receives the on-disk path
 *      and resolves it back to a DocumentReference id.
 *   2. The W2 LangGraph intake-extractor node when the cache misses
 *      (rare for chat-time invocations because the upload pipeline does
 *      most extraction; see W2_ARCHITECTURE.md "three-tier cache").
 *
 * Body:
 *   { patient_id: string, file_path: string, doc_type: 'lab_pdf'|'intake_form'|'medication_list' }
 *
 * Auth: HMAC JWT bridge (same middleware as /chat). The `patient_id` body
 * field MUST match the JWT `sub` / `patient` claim.
 *
 * Response:
 *   200 { status: 'ok', data: ExtractionResult & { tier, validation_errors? } }
 *   400 invalid input / patient mismatch
 *
 * @package   AgentForge
 */

import { Router, type NextFunction, type Request, type Response } from 'express';

import type { ToolContext, ToolHandler } from '../../types/tools.ts';
import type { ExtractionDocType } from '../../schemas/extraction.ts';
import { EXTRACTION_DOC_TYPES } from '../../schemas/extraction.ts';
import {
  patientId as makePatientId,
  siteId as makeSiteId,
  userId as makeUserId,
} from '../../types/ids.ts';

export interface ExtractRoutesDeps {
  /** The attach_and_extract handler built by the orchestrator. */
  attachAndExtract: ToolHandler;
  /** Default site id when X-Site-Id is absent. */
  defaultSiteId: string;
  /** Build a per-request ToolContext that the handler can consume.
   *  Production wires this to the same builder used by /chat so the
   *  extraction sees the patient bundle, FHIR client, etc. */
  buildToolContext(args: {
    patientId: string;
    userId: string;
    siteId: string;
    authToken: string;
  }): Promise<ToolContext>;
}

interface ExtractBody {
  patient_id?: unknown;
  file_path?: unknown;
  doc_type?: unknown;
  conversation_id?: unknown;
}

function isDocType(value: unknown): value is ExtractionDocType {
  return typeof value === 'string' && (EXTRACTION_DOC_TYPES as readonly string[]).includes(value);
}

export function buildExtractRoutes(deps: ExtractRoutesDeps): Router {
  const router = Router();

  router.post(
    '/extract',
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const body = (req.body ?? {}) as ExtractBody;
        if (
          typeof body.patient_id !== 'string'
          || typeof body.file_path !== 'string'
          || !isDocType(body.doc_type)
        ) {
          res.status(400).json({ status: 'error', error: 'invalid_input' });
          return;
        }

        // Authorization: principal from auth middleware MUST match the
        // patient_id in the body. The middleware exposes the principal
        // as req.user (added by buildAuthMiddleware).
        const principal = (req as unknown as { user?: { userId: string; patientId?: string } }).user;
        if (!principal) {
          res.status(401).json({ status: 'error', error: 'unauthenticated' });
          return;
        }
        if (principal.patientId !== undefined && principal.patientId !== body.patient_id) {
          res.status(403).json({ status: 'error', error: 'patient_mismatch' });
          return;
        }

        const authToken = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
        const ctx = await deps.buildToolContext({
          patientId: String(makePatientId(body.patient_id)),
          userId: String(makeUserId(principal.userId)),
          siteId: String(makeSiteId(req.header('X-Site-Id') ?? deps.defaultSiteId)),
          authToken,
        });

        const result = await deps.attachAndExtract.execute(
          {
            patient_id: body.patient_id,
            file_path: body.file_path,
            doc_type: body.doc_type,
          },
          ctx,
        );

        const httpStatus = result.status === 'ok' ? 200 : result.status === 'denied' ? 403 : 400;
        res.status(httpStatus).json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
