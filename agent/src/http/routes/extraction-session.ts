/**
 * `POST /extraction/session` — write an Accept-for-Conversation extraction
 * into Redis keyed by (conversationId, documentId).
 *
 * Called by the OpenEMR PHP UploadController when the user clicks
 * "Accept for conversation" in the review screen. Body carries the edited
 * extraction JSON (re-validated server-side at the PHP layer; we trust
 * but verify here too via the per-doc-type schema).
 *
 * Auth: HMAC JWT bridge.
 *
 * Response:
 *   200 { ok: true }
 *   400 invalid input
 *
 * @package   AgentForge
 */

import { Router, type NextFunction, type Request, type Response } from 'express';

import type { ExtractionResult, ExtractionSessionStore } from '../../extraction/types.ts';
import { EXTRACTION_DOC_TYPES, validatorForDocType, type ExtractionDocType } from '../../schemas/extraction.ts';

export interface ExtractionSessionRoutesDeps {
  sessionStore: ExtractionSessionStore;
}

interface SessionBody {
  conversation_id?: unknown;
  document_id?: unknown;
  doc_type?: unknown;
  extraction_json?: unknown;
  human_reviewed?: unknown;
}

function isDocType(value: unknown): value is ExtractionDocType {
  return typeof value === 'string' && (EXTRACTION_DOC_TYPES as readonly string[]).includes(value);
}

export function buildExtractionSessionRoutes(deps: ExtractionSessionRoutesDeps): Router {
  const router = Router();

  router.post(
    '/extraction/session',
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const body = (req.body ?? {}) as SessionBody;
        if (
          typeof body.conversation_id !== 'string'
          || typeof body.document_id !== 'string'
          || !isDocType(body.doc_type)
          || typeof body.extraction_json !== 'object'
          || body.extraction_json === null
        ) {
          res.status(400).json({ status: 'error', error: 'invalid_input' });
          return;
        }

        const validate = validatorForDocType(body.doc_type);
        if (!validate(body.extraction_json)) {
          res.status(400).json({
            status: 'error',
            error: 'schema_invalid',
            data: { errors: validate.errors ?? [] },
          });
          return;
        }

        const result: ExtractionResult = {
          docType: body.doc_type,
          documentId: body.document_id,
          data: body.extraction_json,
          humanReviewed: body.human_reviewed === true,
          tier: 'session',
        };

        await deps.sessionStore.put({
          conversationId: body.conversation_id,
          documentId: body.document_id,
          result,
        });

        res.status(200).json({ ok: true });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
