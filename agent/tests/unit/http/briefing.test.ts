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
  // Top-level shape unchanged.
  assert.equal(res.body.answer, 'cached');
  assert.equal(res.body.confidence, 'high');
  // W2 spec Req 5 wire shape — citation-wire.ts normalizes the
  // citation at the response boundary. The original fields are
  // preserved (resourceId, claim, etc.) and the spec-required
  // additions are present (source_id alias + FHIR-citation
  // extension defaults derived from resourceType + claim).
  assert.equal(res.body.citations.length, 1);
  const c = res.body.citations[0];
  assert.equal(c.resourceId, 'cond-1', 'resourceId preserved for in-process consumers');
  assert.equal(c.source_id, 'cond-1', 'source_id alias added on the wire (W2 spec)');
  assert.equal(c.claim, 'cached claim');
  assert.equal(c.page_or_section, 'Condition',
    'FHIR citation default page_or_section uses resourceType when no field path was recorded');
  assert.equal(c.field_or_chunk_id, 'Condition');
  assert.equal(c.quote_or_value, 'cached claim',
    'FHIR citation default quote_or_value is the claim text');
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
