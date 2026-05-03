/**
 * `POST /invalidate/:patientId` — drop cached entries for one patient.
 *
 * Called by OpenEMR's write hooks (FHIR/REST/PHP-side event subscriber)
 * whenever a patient resource is created, updated, or deleted within the
 * prewarm window. The agent's bundle + summary caches both get cleared
 * for that patient so the next read goes back to FHIR for fresh data.
 *
 * Auth: requires the same bearer token as /chat / /briefing.
 *
 * Response:
 *   200 { invalidated: true, bundleCleared: bool, summariesCleared: int }
 *
 * @package   AgentForge
 */

import { Router, type NextFunction, type Request, type Response } from 'express';

import type { RedisBundleCache } from '../../cache/bundle-cache.ts';
import type { RedisSummaryCache } from '../../cache/summary-cache.ts';
import {
  patientId as makePatientId,
  siteId as makeSiteId,
} from '../../types/ids.ts';

export interface InvalidateRoutesDeps {
  bundleCache: RedisBundleCache;
  summaryCache: RedisSummaryCache;
  defaultSiteId: string;
}

export function buildInvalidateRoutes(deps: InvalidateRoutesDeps): Router {
  const router = Router();

  router.post(
    '/invalidate/:patientId',
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      try {
        const pid = makePatientId(req.params['patientId']);
        const site = makeSiteId(req.header('X-Site-Id') ?? deps.defaultSiteId);

        await deps.bundleCache.invalidate(site, pid);
        const summariesCleared = await deps.summaryCache.invalidateForPatient(site, pid);

        res.status(200).json({
          invalidated: true,
          bundleCleared: true,
          summariesCleared,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
