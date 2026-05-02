/**
 * Composition smoke test for the production wiring root.
 *
 * Goal: prove that every subsystem (S1 through S11) can be instantiated
 * by `compose(loadConfig(...))` against a stubbed environment, without
 * actually opening the HTTP listener, calling Anthropic, or hitting
 * OpenEMR. Catches contract drift between subsystems early — adding a new
 * required dep to any factory will break this test before it breaks the
 * Docker build.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { ConfigError, loadConfig } from '../../../src/config.ts';
import {
  buildIntrospectingValidator,
  compose,
} from '../../../src/main.ts';

function stubEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    OPENEMR_BASE_URL: 'https://localhost:9300/apis/default/fhir',
    OAUTH_CLIENT_ID: 'test-client',
    OAUTH_CLIENT_SECRET: 'test-secret',
    ANTHROPIC_API_KEY: 'sk-test-placeholder',
    REDIS_USE_MOCK: 'true',
    PREWARM_ENABLED: 'false',
    ...overrides,
  };
}

test('loadConfig: rejects missing required env without allowMissingForTests', () => {
  assert.throws(
    () => loadConfig({ env: {} }),
    (err: unknown) => err instanceof ConfigError,
  );
});

test('loadConfig: derives OAuth token + introspect URLs from FHIR base', () => {
  const config = loadConfig({ env: stubEnv() });
  assert.equal(config.openemr.tokenUrl, 'https://localhost:9300/oauth2/default/token');
  assert.equal(config.openemr.introspectUrl, 'https://localhost:9300/oauth2/default/introspect');
});

test('loadConfig: applies defaults for optional knobs', () => {
  const config = loadConfig({ env: stubEnv() });
  assert.equal(config.server.port, 3000);
  assert.equal(config.server.siteId, 'default');
  assert.equal(config.cache.bundleTtlSeconds, 600);
  assert.equal(config.anthropic.model, 'claude-haiku-4-5-20251001');
  assert.equal(config.redis.url, 'redis://localhost:6379');
  assert.equal(config.langfuse.baseUrl, undefined);
});

test('loadConfig: parses PORT, PREWARM_ENABLED, PREWARM_TICK_MS', () => {
  const config = loadConfig({
    env: stubEnv({ PORT: '4567', PREWARM_ENABLED: 'true', PREWARM_TICK_MS: '15000' }),
  });
  assert.equal(config.server.port, 4567);
  assert.equal(config.prewarm.enabled, true);
  assert.equal(config.prewarm.tickIntervalMs, 15_000);
});

test('loadConfig: rejects invalid PORT', () => {
  assert.throws(
    () => loadConfig({ env: stubEnv({ PORT: 'banana' }) }),
    (err: unknown) => err instanceof ConfigError,
  );
});

test('loadConfig: allowMissingForTests substitutes placeholder credentials', () => {
  const config = loadConfig({ env: {}, allowMissingForTests: true });
  assert.ok(config.openemr.baseUrl.length > 0);
  assert.ok(config.oauth.clientId.length > 0);
  assert.ok(config.anthropic.apiKey.length > 0);
});

test('compose: wires every subsystem without throwing (prewarm off)', () => {
  const config = loadConfig({ env: stubEnv() });
  const app = compose(config);

  // Each layer should produce a non-null wiring.
  assert.ok(app.tracer, 'tracer should be wired');
  assert.ok(app.anthropic, 'anthropic should be wired');
  assert.ok(app.tokenSource, 'tokenSource should be wired');
  assert.ok(app.fhir, 'fhir should be wired');
  assert.ok(app.redis, 'redis should be wired');
  assert.ok(app.orchestrator, 'orchestrator should be wired');
  assert.equal(app.prewarm, null, 'prewarm disabled → null');

  // Server deps must include the orchestrator + a validateToken impl.
  assert.equal(app.serverDeps.orchestrator, app.orchestrator);
  assert.equal(typeof app.serverDeps.validateToken, 'function');
  assert.equal(app.serverDeps.defaultSiteId, 'default');
});

test('compose: enables prewarm worker when PREWARM_ENABLED=true', () => {
  const config = loadConfig({ env: stubEnv({ PREWARM_ENABLED: 'true' }) });
  const app = compose(config);
  assert.ok(app.prewarm, 'prewarm worker should be wired');
});

test('compose: orchestrator surface satisfies the Orchestrator contract', () => {
  const config = loadConfig({ env: stubEnv() });
  const app = compose(config);
  assert.equal(typeof app.orchestrator.chat, 'function');
  assert.equal(typeof app.orchestrator.briefing, 'function');
});

test('compose: redis mock satisfies RedisProbe', async () => {
  const config = loadConfig({ env: stubEnv() });
  const app = compose(config);
  // ioredis-mock returns 'PONG' on ping(); satisfies RedisProbe.
  const reply = await app.redis.ping();
  assert.equal(typeof reply, 'string');
  assert.ok(reply === 'PONG' || reply === 'pong');
  await app.redis.quit().catch(() => undefined);
});

test('buildIntrospectingValidator: accepts active tokens, rejects inactive', async () => {
  let lastUrl = '';
  const fakeFetch = (async (url: string, _init?: RequestInit) => {
    lastUrl = url;
    return new Response(JSON.stringify({ active: true, sub: 'user-42', patient: 'patient-x' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  const validator = buildIntrospectingValidator({
    introspectUrl: 'https://example.test/oauth2/default/introspect',
    clientId: 'cid',
    clientSecret: 'sec',
    fetchImpl: fakeFetch,
  });
  const principal = await validator('bearer-token');
  assert.equal(principal.userId, 'user-42');
  assert.equal(principal.patientId, 'patient-x');
  assert.equal(lastUrl, 'https://example.test/oauth2/default/introspect');

  const inactiveFetch = (async () =>
    new Response(JSON.stringify({ active: false }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
  const validator2 = buildIntrospectingValidator({
    introspectUrl: 'https://example.test/oauth2/default/introspect',
    clientId: 'cid',
    clientSecret: 'sec',
    fetchImpl: inactiveFetch,
  });
  await assert.rejects(validator2('whatever'));
});
