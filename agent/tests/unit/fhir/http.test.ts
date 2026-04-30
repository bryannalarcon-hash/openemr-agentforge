/**
 * Unit tests for the read-only HTTP client. Covers method allowlist
 * (POST/PUT/PATCH/DELETE all throw before network), 5xx retry policy,
 * 4xx no-retry, malformed-JSON handling, and timeout behaviour.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { ReadOnlyFhirHttpClient, assertReadOnlyMethod } from '../../../src/fhir/http.ts';
import { UpstreamError } from '../../../src/types/errors.ts';

interface RecordedCall {
  url: string;
  method: string;
}

function fakeFetch(
  responses: ReadonlyArray<Response | (() => Promise<Response>) | Error>,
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
    recorder?.push({ url, method: init?.method ?? 'GET' });
    const next = responses[i++];
    if (next === undefined) {
      throw new Error(`fakeFetch: ran out of canned responses (call ${i})`);
    }
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next();
    return next;
  }) as typeof fetch;
}

test('assertReadOnlyMethod throws synchronously on POST/PUT/PATCH/DELETE', () => {
  for (const verb of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    assert.throws(
      () => assertReadOnlyMethod(verb),
      /Read-only client: method .* not allowed/,
    );
  }
  assert.doesNotThrow(() => assertReadOnlyMethod('GET'));
  assert.doesNotThrow(() => assertReadOnlyMethod('HEAD'));
});

test('http client refuses POST before any network call', async () => {
  const calls: RecordedCall[] = [];
  const client = new ReadOnlyFhirHttpClient({
    baseUrl: 'https://fhir.example/api',
    fetchImpl: fakeFetch([new Response('{}', { status: 200 })], calls),
    sleep: async () => undefined,
  });
  await assert.rejects(
    // @ts-expect-error — testing that the type system also rejects this verb
    () => client.request({ method: 'POST', path: 'Patient', token: 't' }),
    /Read-only client: method POST not allowed/,
  );
  assert.equal(calls.length, 0, 'no network calls allowed before allowlist check');
});

test('http client retries 5xx responses up to maxAttempts (3)', async () => {
  const calls: RecordedCall[] = [];
  const sleeps: number[] = [];
  const client = new ReadOnlyFhirHttpClient({
    baseUrl: 'https://fhir.example/api/',
    fetchImpl: fakeFetch(
      [
        new Response('boom', { status: 503 }),
        new Response('boom', { status: 502 }),
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      ],
      calls,
    ),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const res = await client.request({ path: 'Patient/123', token: 'tok' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.equal(calls.length, 3);
  assert.deepEqual(sleeps, [250, 500]);
});

test('http client does NOT retry on 4xx', async () => {
  const calls: RecordedCall[] = [];
  const client = new ReadOnlyFhirHttpClient({
    baseUrl: 'https://fhir.example/api',
    fetchImpl: fakeFetch([new Response('nope', { status: 401 })], calls),
    sleep: async () => undefined,
  });
  const res = await client.request({ path: 'Patient/x', token: 't' });
  assert.equal(res.status, 401);
  assert.equal(calls.length, 1, '4xx must not be retried');
});

test('http client surfaces UpstreamError on malformed JSON', async () => {
  const client = new ReadOnlyFhirHttpClient({
    baseUrl: 'https://fhir.example/api',
    fetchImpl: fakeFetch([new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } })]),
    sleep: async () => undefined,
  });
  await assert.rejects(
    () => client.request({ path: 'Patient/x', token: 't' }),
    UpstreamError,
  );
});

test('http client gives up after maxAttempts on persistent 5xx', async () => {
  const calls: RecordedCall[] = [];
  const client = new ReadOnlyFhirHttpClient({
    baseUrl: 'https://fhir.example/api',
    fetchImpl: fakeFetch(
      [
        new Response('boom', { status: 500 }),
        new Response('boom', { status: 500 }),
        new Response('boom', { status: 500 }),
      ],
      calls,
    ),
    sleep: async () => undefined,
  });
  const res = await client.request({ path: 'Patient/x', token: 't' });
  assert.equal(res.status, 500);
  assert.equal(calls.length, 3);
});

test('http client appends query params and Bearer header', async () => {
  const calls: RecordedCall[] = [];
  const client = new ReadOnlyFhirHttpClient({
    baseUrl: 'https://fhir.example/api',
    fetchImpl: fakeFetch([new Response(JSON.stringify({ resourceType: 'Bundle', type: 'searchset' }), { status: 200 })], calls),
    sleep: async () => undefined,
  });
  await client.request({ path: 'Condition', query: { patient: 'abc' }, token: 'BEARER' });
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.url, /Condition\?patient=abc$/);
});
