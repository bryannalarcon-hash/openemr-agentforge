/**
 * MockOrchestratorAPI — Express app exposing the same HTTP shape S11 will
 * eventually serve, but proxying to MockOrchestrator for fixture data.
 * Used by S8 (UI module) for Cypress tests during parallel build.
 *
 * Routes:
 *   POST /chat                              SSE stream of OrchestratorEvents.
 *   GET  /briefing/:patientId/:appointmentId  JSON FinalAnswer.
 *
 * @package   AgentForge
 */

import express, { type Express, type Request, type Response } from 'express';

import type { Orchestrator } from '../../types/orchestrator.ts';
import {
  appointmentId as makeAppointmentId,
  conversationId as makeConversationId,
  patientId as makePatientId,
  siteId as makeSiteId,
  userId as makeUserId,
} from '../../types/ids.ts';
import { MockOrchestrator } from './mock-orchestrator.ts';

export interface MockOrchestratorAPIOptions {
  orchestrator?: Orchestrator;
  defaultSiteId?: string;
  defaultUserId?: string;
}

export function createMockOrchestratorAPI(
  options: MockOrchestratorAPIOptions = {},
): { app: Express; orchestrator: Orchestrator } {
  const orchestrator = options.orchestrator ?? new MockOrchestrator();
  const defaultSite = options.defaultSiteId ?? 'site-default';
  const defaultUser = options.defaultUserId ?? 'user-default';

  const app = express();
  app.use(express.json());

  app.post('/chat', async (req: Request, res: Response) => {
    const body = req.body as {
      conversationId?: string;
      patientId?: string;
      appointmentId?: string;
      message?: string;
    };
    if (!body?.patientId || !body?.message) {
      res.status(400).json({ error: 'patientId and message are required' });
      return;
    }
    const headerSite = req.header('X-Site-Id') ?? defaultSite;
    const auth = req.header('Authorization') ?? '';
    if (!auth.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authorization header required' });
      return;
    }
    const token = auth.slice('Bearer '.length);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    try {
      const stream = orchestrator.chat({
        conversationId: makeConversationId(body.conversationId ?? `conv-${Date.now()}`),
        userId: makeUserId(defaultUser),
        userToken: token,
        patientId: makePatientId(body.patientId),
        siteId: makeSiteId(headerSite),
        ...(body.appointmentId ? { appointmentId: makeAppointmentId(body.appointmentId) } : {}),
        userMessage: body.message,
      });
      for await (const event of stream) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      res.end();
    } catch (err) {
      res.write(
        `data: ${JSON.stringify({ type: 'stop', reason: err instanceof Error ? err.message : 'error' })}\n\n`,
      );
      res.end();
    }
  });

  app.get('/briefing/:patientId/:appointmentId', async (req: Request, res: Response) => {
    const headerSite = req.header('X-Site-Id') ?? defaultSite;
    const auth = req.header('Authorization') ?? '';
    if (!auth.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Authorization header required' });
      return;
    }
    const token = auth.slice('Bearer '.length);
    try {
      const answer = await orchestrator.briefing({
        userId: makeUserId(defaultUser),
        patientId: makePatientId(req.params.patientId),
        siteId: makeSiteId(headerSite),
        appointmentId: makeAppointmentId(req.params.appointmentId),
        userToken: token,
      });
      res.status(200).json(answer);
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'briefing failed' });
    }
  });

  return { app, orchestrator };
}
