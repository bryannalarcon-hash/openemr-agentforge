/**
 * `GET /briefing/:patientId/:appointmentId` — synchronous JSON `FinalAnswer`.
 *
 * Body is whatever the orchestrator returned (cache hit OR freshly
 * rendered). Errors are passed to the typed error handler:
 *  - `ForbiddenError` → 403
 *  - `NotFoundError`  → 404
 *  - `UpstreamError`  → 502
 *  - anything else    → 500 with a generic body.
 *
 * @package   AgentForge
 */

import { Router, type NextFunction, type Request, type Response } from 'express';

import type { Orchestrator } from '../../types/orchestrator.ts';
import {
  appointmentId as makeAppointmentId,
  patientId as makePatientId,
  siteId as makeSiteId,
} from '../../types/ids.ts';
import { requirePrincipal } from '../middleware/auth.ts';
import { normalizeFinalAnswerForWire } from '../../orchestrator/citation-wire.ts';

export interface BriefingRoutesDeps {
  orchestrator: Orchestrator;
  /** Default site ID used when no `X-Site-Id` header is supplied. */
  defaultSiteId: string;
}

export function buildBriefingRoutes(deps: BriefingRoutesDeps): Router {
  const router = Router();

  router.get(
    '/briefing/:patientId/:appointmentId',
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const principal = requirePrincipal(req);
        const pid = makePatientId(req.params['patientId']);
        const apptId = makeAppointmentId(req.params['appointmentId']);
        const site = makeSiteId(req.header('X-Site-Id') ?? deps.defaultSiteId);
        const token = req.locals?.token;

        const role = req.header('X-Clinician-Role')?.trim().toLowerCase();
        const answer = await deps.orchestrator.briefing({
          userId: principal.userId,
          patientId: pid,
          siteId: site,
          appointmentId: apptId,
          ...(token !== undefined ? { userToken: token } : {}),
          ...(role ? { clinicianRole: role } : {}),
        });
        // W2 spec Req 5 wire shape — see citation-wire.ts. Mirrors
        // chat.ts SSE writer normalization so /briefing and /chat emit
        // the same citation shape (source_id alias + FHIR extension
        // defaults).
        res.status(200).json(normalizeFinalAnswerForWire(answer));
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
