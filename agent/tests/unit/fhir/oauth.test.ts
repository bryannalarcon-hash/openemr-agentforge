/**
 * Unit tests for OAuthTokenSource — system-token mint + cache + auto-refresh,
 * user-token refresh, missing refresh_token error, malformed-response error.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { OAuthTokenSource } from '../../../src/fhir/oauth.ts';
import { UpstreamError } from '../../../src/types/errors.ts';
import { patientId, userId } from '../../../src/types/ids.ts';
import type { UserAuthToken } from '../../../src/types/oauth.ts';

interface RecordedCall {
  url: string;
  body: string;
}

function fakeFetch(
  responses: ReadonlyArray<Response>,
  recorder?: RecordedCall[],
): typeof fetch {
  let i = 0;
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    const body = typeof init?.body === 'string' ? init.body : '';
    recorder?.push({ url, body });
    const next = responses[i++];
    if (next === undefined) throw new Error(`fakeFetch: out of canned responses (call ${i})`);
    return next;
  }) as typeof fetch;
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('getSystemToken mints via client_credentials and caches the result', async () => {
  const calls: RecordedCall[] = [];
  let now = 1_000_000;
  const src = new OAuthTokenSource({
    tokenUrl: 'https://idp.example/token',
    clientId: 'cid',
    clientSecret: 'csecret',
    fetchImpl: fakeFetch(
      [jsonResponse({ access_token: 'sys-1', expires_in: 3600, scope: 'system/*.read' })],
      calls,
    ),
    now: () => now,
  });

  const t1 = await src.getSystemToken();
  assert.equal(t1.access_token, 'sys-1');
  assert.deepEqual(t1.scopes, ['system/*.read']);
  assert.equal(calls.length, 1, 'mint occurred exactly once');
  assert.match(calls[0]!.body, /grant_type=client_credentials/);

  // Second call (still well before expiry) hits cache.
  now += 60_000;
  const t2 = await src.getSystemToken();
  assert.equal(t2.access_token, 'sys-1');
  assert.equal(calls.length, 1, 'cached token reused, no second mint');
});

test('getSystemToken auto-refreshes 60s before expires_at', async () => {
  const calls: RecordedCall[] = [];
  let now = 0;
  const src = new OAuthTokenSource({
    tokenUrl: 'https://idp.example/token',
    clientId: 'cid',
    clientSecret: 'cs',
    refreshLeadMs: 60_000,
    fetchImpl: fakeFetch(
      [
        jsonResponse({ access_token: 'sys-1', expires_in: 100, scope: 'system/*.read' }),
        jsonResponse({ access_token: 'sys-2', expires_in: 100, scope: 'system/*.read' }),
      ],
      calls,
    ),
    now: () => now,
  });

  const t1 = await src.getSystemToken();
  assert.equal(t1.access_token, 'sys-1');
  // Move clock to 41s before expiry (within 60s lead window) → refresh.
  now += (100 - 59) * 1000;
  const t2 = await src.getSystemToken();
  assert.equal(t2.access_token, 'sys-2', 'auto-refresh triggered within lead window');
  assert.equal(calls.length, 2);
});

test('refreshUserToken issues refresh_token grant and preserves patientId', async () => {
  const calls: RecordedCall[] = [];
  const now = 2_000_000;
  const src = new OAuthTokenSource({
    tokenUrl: 'https://idp.example/token',
    clientId: 'cid',
    clientSecret: 'cs',
    fetchImpl: fakeFetch(
      [
        jsonResponse({
          access_token: 'user-new',
          refresh_token: 'r2',
          expires_in: 1800,
          scope: 'user/Patient.read patient/*.read',
        }),
      ],
      calls,
    ),
    now: () => now,
  });

  const original: UserAuthToken = {
    access_token: 'old',
    refresh_token: 'r1',
    expires_at: new Date(now - 1000).toISOString(),
    scopes: ['user/Patient.read'],
    userId: userId('u-99'),
    patientId: patientId('p-1'),
  };
  const refreshed = await src.refreshUserToken(original);
  assert.equal(refreshed.access_token, 'user-new');
  assert.equal(refreshed.refresh_token, 'r2');
  assert.equal(refreshed.userId, original.userId, 'userId preserved');
  assert.equal(refreshed.patientId, original.patientId, 'patientId preserved');
  assert.match(calls[0]!.body, /grant_type=refresh_token/);
  assert.match(calls[0]!.body, /refresh_token=r1/);
});

test('refreshUserToken throws UpstreamError when no refresh_token present', async () => {
  const src = new OAuthTokenSource({
    tokenUrl: 'https://idp.example/token',
    clientId: 'cid',
    clientSecret: 'cs',
    fetchImpl: fakeFetch([], []),
  });
  const t: UserAuthToken = {
    access_token: 'old',
    expires_at: new Date().toISOString(),
    scopes: [],
    userId: userId('u'),
  };
  await assert.rejects(() => src.refreshUserToken(t), UpstreamError);
});

test('client_credentials malformed response surfaces UpstreamError', async () => {
  const src = new OAuthTokenSource({
    tokenUrl: 'https://idp.example/token',
    clientId: 'cid',
    clientSecret: 'cs',
    fetchImpl: fakeFetch([jsonResponse({ wrong: 'shape' })]),
  });
  await assert.rejects(() => src.getSystemToken(), UpstreamError);
});

test('client_credentials non-2xx response surfaces UpstreamError with detail', async () => {
  const src = new OAuthTokenSource({
    tokenUrl: 'https://idp.example/token',
    clientId: 'cid',
    clientSecret: 'cs',
    fetchImpl: fakeFetch([jsonResponse({ error: 'invalid_client', error_description: 'bad creds' }, 401)]),
  });
  await assert.rejects(
    () => src.getSystemToken(),
    /invalid_client: bad creds/,
  );
});

test('concurrent getSystemToken collapses to a single mint', async () => {
  const calls: RecordedCall[] = [];
  let resolveMint: ((r: Response) => void) | undefined;
  const responsePromise = new Promise<Response>((r) => {
    resolveMint = r;
  });
  const fetchImpl: typeof fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    calls.push({ url, body: typeof init?.body === 'string' ? init.body : '' });
    return responsePromise;
  }) as typeof fetch;

  const src = new OAuthTokenSource({
    tokenUrl: 'https://idp.example/token',
    clientId: 'cid',
    clientSecret: 'cs',
    fetchImpl,
  });
  const a = src.getSystemToken();
  const b = src.getSystemToken();
  resolveMint!(jsonResponse({ access_token: 'sys', expires_in: 600, scope: 'system/*.read' }));
  const [ta, tb] = await Promise.all([a, b]);
  assert.equal(ta.access_token, 'sys');
  assert.equal(tb.access_token, 'sys');
  assert.equal(calls.length, 1, 'in-flight mint dedup must collapse concurrent callers');
});
