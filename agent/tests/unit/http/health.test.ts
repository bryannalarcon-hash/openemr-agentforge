/**
 * Unit tests for /health and /ready.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import express from 'express';
import request from 'supertest';

import { buildHealthRoutes, type RedisProbe } from '../../../src/http/routes/health.ts';
import type { TokenSource } from '../../../src/types/oauth.ts';

const okRedis: RedisProbe = { async ping() { return 'PONG'; } };
const downRedis: RedisProbe = { async ping() { throw new Error('ECONNREFUSED'); } };

const okTokenSource: TokenSource = {
  async getSystemToken() {
    return { access_token: 'tok', expires_at: new Date(Date.now() + 60_000).toISOString(), scopes: [] };
  },
  async refreshUserToken(t) { return t; },
};
const downTokenSource: TokenSource = {
  async getSystemToken() { throw new Error('OpenEMR unreachable'); },
  async refreshUserToken(t) { return t; },
};

function buildApp(redis: RedisProbe, tokenSource: TokenSource) {
  const app = express();
  app.use(buildHealthRoutes({ redis, tokenSource }));
  return app;
}

test('health: always 200', async () => {
  const app = buildApp(downRedis, downTokenSource);
  const res = await request(app).get('/health');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'ok');
});

test('ready: 200 when Redis up + system token mintable', async () => {
  const app = buildApp(okRedis, okTokenSource);
  const res = await request(app).get('/ready');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'ready');
  assert.equal(res.body.checks.redis, 'ok');
  assert.equal(res.body.checks.systemToken, 'ok');
});

test('ready: 503 when Redis down', async () => {
  const app = buildApp(downRedis, okTokenSource);
  const res = await request(app).get('/ready');
  assert.equal(res.status, 503);
  assert.equal(res.body.checks.redis, 'down');
});

test('ready: 503 when system token unmintable', async () => {
  const app = buildApp(okRedis, downTokenSource);
  const res = await request(app).get('/ready');
  assert.equal(res.status, 503);
  assert.equal(res.body.checks.systemToken, 'unmintable');
});

// ─── T5: kubernetes-convention aliases (/health/live + /health/ready) ──

test('health/live: always 200 (does not touch redis or token source)', async () => {
  const app = buildApp(downRedis, downTokenSource);
  const res = await request(app).get('/health/live');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'ok');
});

test('health/ready: 200 when redis + system token both healthy', async () => {
  const app = buildApp(okRedis, okTokenSource);
  const res = await request(app).get('/health/ready');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'ready');
});

test('health/ready: 503 when redis down', async () => {
  const app = buildApp(downRedis, okTokenSource);
  const res = await request(app).get('/health/ready');
  assert.equal(res.status, 503);
  assert.equal(res.body.checks.redis, 'down');
});

test('health/ready: 503 when token source down', async () => {
  const app = buildApp(okRedis, downTokenSource);
  const res = await request(app).get('/health/ready');
  assert.equal(res.status, 503);
  assert.equal(res.body.checks.systemToken, 'unmintable');
});
