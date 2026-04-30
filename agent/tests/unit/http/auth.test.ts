/**
 * Unit tests for the auth middleware.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import express from 'express';
import request from 'supertest';

import { buildAuthMiddleware, type ValidateToken } from '../../../src/http/middleware/auth.ts';

function buildApp(validateToken: ValidateToken) {
  const app = express();
  app.use(express.json());
  app.use(buildAuthMiddleware({ validateToken }));
  app.get('/echo', (req, res) => {
    res.json({ principal: req.locals?.auth, token: req.locals?.token });
  });
  return app;
}

test('auth: missing Authorization header → 401', async () => {
  const app = buildApp(async () => ({ userId: 'u1' }));
  const res = await request(app).get('/echo');
  assert.equal(res.status, 401);
  assert.equal(res.body.error, 'unauthorized');
  assert.equal(res.body.reason, 'missing_authorization_header');
});

test('auth: invalid scheme → 401', async () => {
  const app = buildApp(async () => ({ userId: 'u1' }));
  const res = await request(app).get('/echo').set('Authorization', 'Basic xyz');
  assert.equal(res.status, 401);
  assert.equal(res.body.reason, 'invalid_authorization_scheme');
});

test('auth: validator throws → 401 with invalid_token reason', async () => {
  const app = buildApp(async () => {
    throw new Error('token expired at 2025-01-01');
  });
  const res = await request(app).get('/echo').set('Authorization', 'Bearer expired-token');
  assert.equal(res.status, 401);
  assert.equal(res.body.reason, 'invalid_token');
  // Crucially: the upstream message must NOT leak.
  assert.ok(!JSON.stringify(res.body).includes('expired at'));
});

test('auth: valid token → next() runs and principal is on req.locals', async () => {
  const app = buildApp(async (token) => {
    assert.equal(token, 'good');
    return { userId: 'dr-chen', patientId: 'patient-elena-rivera' };
  });
  const res = await request(app).get('/echo').set('Authorization', 'Bearer good');
  assert.equal(res.status, 200);
  assert.equal(res.body.principal.userId, 'dr-chen');
  assert.equal(res.body.principal.patientId, 'patient-elena-rivera');
  assert.equal(res.body.token, 'good');
});

test('auth: validator returns malformed userId → 401', async () => {
  const app = buildApp(async () => ({ userId: '' }));
  const res = await request(app).get('/echo').set('Authorization', 'Bearer t');
  assert.equal(res.status, 401);
  assert.equal(res.body.reason, 'invalid_principal');
});
