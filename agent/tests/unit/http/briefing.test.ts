/**
 * Unit tests for `GET /briefing/:patientId/:appointmentId`.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import request from 'supertest';

import { MockOrchestrator } from '../../../src/fixtures/mocks/mock-orchestrator.ts';
import { buildServer } from '../../../src/http/server.ts';
import type { RedisProbe } from '../../../src/http/routes/health.ts';
import { ForbiddenError } from '../../../src/types/errors.ts';
import type { TokenSource } from '../../../src/types/oauth.ts';
import {
  appointmentId as makeAppointmentId,
  patientId as makePatientId,
} from '../../../src/types/ids.ts';
import type { FinalAnswer } from '../../../src/types/citations.ts';

const okRedis: RedisProbe = { async ping() { return 'PONG'; } };
const okTokenSource: TokenSource = {
  async getSystemToken() {
    return { access_token: 'tok', expires_at: new Date(Date.now() + 60_000).toISOString(), scopes: [] };
  },
  async refreshUserToken(t) { return t; },
};

function build(orchestrator = new MockOrchestrator()) {
  const built = buildServer({
    orchestrator,
    validateToken: async () => ({ userId: 'dr-chen', patientId: 'patient-elena-rivera' }),
    redis: okRedis,
    tokenSource: okTokenSource,
    defaultSiteId: 'site-default',
  });
  return { built, orchestrator };
}

test('briefing: cache-hit-style synchronous return → 200 + FinalAnswer', async () => {
  const { built, orchestrator } = build();
  const cached: FinalAnswer = {
    answer: 'cached',
    citations: [{ resourceType: 'Condition', resourceId: 'cond-1', claim: 'cached claim' }],
    confidence: 'high',
  };
  orchestrator.setBriefing(makePatientId('patient-elena-rivera'), cached);

  const res = await request(built.app)
    .get('/briefing/patient-elena-rivera/appt-001')
    .set('Authorization', 'Bearer tok');

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, cached);
  assert.equal(orchestrator.briefingCalls.length, 1);
  assert.equal(orchestrator.briefingCalls[0]?.patientId, makePatientId('patient-elena-rivera'));
  assert.equal(orchestrator.briefingCalls[0]?.appointmentId, makeAppointmentId('appt-001'));
});

test('briefing: cache-miss-style render → 200 + freshly rendered FinalAnswer', async () => {
  const { built, orchestrator } = build();
  // No setBriefing — falls back to defaultBriefing.
  const res = await request(built.app)
    .get('/briefing/patient-elena-rivera/appt-002')
    .set('Authorization', 'Bearer tok');
  assert.equal(res.status, 200);
  assert.equal(res.body.answer, orchestrator.defaultBriefing.answer);
  assert.equal(res.body.citations.length, orchestrator.defaultBriefing.citations.length);
});

test('briefing: ForbiddenError from orchestrator → 403', async () => {
  const orchestrator = new MockOrchestrator();
  orchestrator.briefing = async () => {
    throw new ForbiddenError('ACL denied');
  };
  const { built } = build(orchestrator);
  const res = await request(built.app)
    .get('/briefing/patient-elena-rivera/appt-003')
    .set('Authorization', 'Bearer tok');
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'forbidden');
});
