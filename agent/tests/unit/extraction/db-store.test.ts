/**
 * Q7 tier-2 — buildHttpExtractionDbStore unit tests.
 *
 * Pins the wire contract with `pending_extraction_lookup.php`:
 *   - HTTP 200 + status='ok' → returns ExtractionResult with tier='db'.
 *   - HTTP 404 → null (graceful: chat falls through to tier 3).
 *   - HTTP 401 → null (auth misconfigured, do NOT throw).
 *   - Network error / timeout → null (chat must remain robust).
 *   - JWT carries iss='agent', aud='openemr', sub='system', valid sig.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHmac } from 'node:crypto';

import { buildHttpExtractionDbStore } from '../../../src/extraction/db-store.ts';

interface FetchCall {
    url: string;
    method: string;
    headers: Record<string, string>;
}

function fakeFetchOk(body: unknown, status = 200): { fetch: typeof fetch; calls: FetchCall[] } {
    const calls: FetchCall[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : (input as URL).toString();
        const headers: Record<string, string> = {};
        const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
        for (const [k, v] of Object.entries(rawHeaders)) headers[k.toLowerCase()] = String(v);
        calls.push({ url, method: init?.method ?? 'GET', headers });
        return new Response(JSON.stringify(body), {
            status,
            headers: { 'content-type': 'application/json' },
        });
    };
    return { fetch, calls };
}

function b64url(bytes: Buffer): string {
    return bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

test('db-store: 200 ok returns ExtractionResult with tier=db', async () => {
    const { fetch, calls } = fakeFetchOk({
        status: 'ok',
        doc_type: 'lab_pdf',
        extraction_json: { fields: [{ test_name: 'Hemoglobin', value: 11.2 }] },
    });
    const store = buildHttpExtractionDbStore({
        endpointBaseUrl: 'https://localhost:9300/interface/modules/custom_modules/oe-module-clinical-copilot/public',
        hmacSecret: 'shh',
        fetchImpl: fetch,
        now: () => 1_000_000_000_000,
    });
    const result = await store.get({ documentId: 'doc-7' });
    assert.ok(result);
    assert.equal(result!.docType, 'lab_pdf');
    assert.equal(result!.tier, 'db');
    assert.equal(result!.documentId, 'doc-7');
    assert.equal(result!.humanReviewed, true);
    assert.deepEqual(result!.data, { fields: [{ test_name: 'Hemoglobin', value: 11.2 }] });

    assert.equal(calls.length, 1);
    assert.match(calls[0]!.url, /pending_extraction_lookup\.php\?document_id=doc-7$/);
    assert.equal(calls[0]!.method, 'GET');
});

test('db-store: 404 returns null (tier-2 miss → caller falls through to tier 3)', async () => {
    const { fetch } = fakeFetchOk({ status: 'not_found' }, 404);
    const store = buildHttpExtractionDbStore({
        endpointBaseUrl: 'https://localhost:9300/interface/modules/custom_modules/oe-module-clinical-copilot/public',
        hmacSecret: 'shh', fetchImpl: fetch, now: () => 0,
    });
    const result = await store.get({ documentId: 'doc-missing' });
    assert.equal(result, null);
});

test('db-store: 401 returns null (auth misconfigured — never throws)', async () => {
    const { fetch } = fakeFetchOk({ status: 'error', error: 'unauthenticated' }, 401);
    const store = buildHttpExtractionDbStore({
        endpointBaseUrl: 'https://example/openemr',
        hmacSecret: 'shh', fetchImpl: fetch, now: () => 0,
    });
    const result = await store.get({ documentId: 'doc-1' });
    assert.equal(result, null,
        '401 must downgrade to a tier-2 miss so the chat turn keeps working');
});

test('db-store: network error returns null (does not throw)', async () => {
    const fetchImpl: typeof fetch = async () => {
        throw new TypeError('network_unreachable');
    };
    const store = buildHttpExtractionDbStore({
        endpointBaseUrl: 'https://example/openemr',
        hmacSecret: 'shh', fetchImpl, now: () => 0,
    });
    const result = await store.get({ documentId: 'doc-1' });
    assert.equal(result, null);
});

test('db-store: empty hmac secret short-circuits with null (no fetch attempted)', async () => {
    let fetchCalls = 0;
    const fetchImpl: typeof fetch = async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
    };
    const store = buildHttpExtractionDbStore({
        endpointBaseUrl: 'https://example/openemr',
        hmacSecret: '',
        fetchImpl, now: () => 0,
    });
    const result = await store.get({ documentId: 'doc-1' });
    assert.equal(result, null);
    assert.equal(fetchCalls, 0,
        'no secret = no JWT = no point hitting the endpoint (the PHP would 401)');
});

test('db-store: mints a JWT with iss=agent / aud=openemr / sub=system / valid HMAC', async () => {
    const { fetch, calls } = fakeFetchOk({ status: 'not_found' }, 404);
    const secret = 'shared-hmac-secret';
    const fixedNow = 1_700_000_000_000; // ms
    const store = buildHttpExtractionDbStore({
        endpointBaseUrl: 'https://example/openemr',
        hmacSecret: secret,
        fetchImpl: fetch,
        now: () => fixedNow,
        jwtLifetimeSec: 60,
    });
    await store.get({ documentId: 'doc-7' });

    assert.equal(calls.length, 1);
    const auth = calls[0]!.headers['authorization'];
    assert.ok(auth?.startsWith('Bearer '));
    const jwt = auth!.slice(7);
    const [h, p, sig] = jwt.split('.');
    assert.ok(h && p && sig);

    // Header decodes to {alg:HS256, typ:JWT}.
    const header = JSON.parse(Buffer.from(h!.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    assert.deepEqual(header, { alg: 'HS256', typ: 'JWT' });

    // Payload carries spec-required claims.
    const payload = JSON.parse(Buffer.from(p!.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    assert.equal(payload.iss, 'agent');
    assert.equal(payload.aud, 'openemr');
    assert.equal(payload.sub, 'system');
    assert.equal(typeof payload.iat, 'number');
    assert.equal(typeof payload.exp, 'number');
    assert.equal(payload.exp - payload.iat, 60);
    assert.equal(payload.iat, Math.floor(fixedNow / 1000));

    // Signature verifies against the secret. This is the load-bearing
    // assertion — without it the PHP endpoint would 401 every request.
    const expectedSig = createHmac('sha256', secret).update(`${h!}.${p!}`).digest();
    const actualSig = Buffer.from(sig!.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    assert.ok(expectedSig.equals(actualSig), 'JWT signature must verify against the shared secret');
});

test('db-store: rejects response with bad doc_type (silent miss)', async () => {
    const { fetch } = fakeFetchOk({
        status: 'ok',
        doc_type: 'not_a_doc_type',
        extraction_json: { foo: 'bar' },
    });
    const store = buildHttpExtractionDbStore({
        endpointBaseUrl: 'https://example/openemr',
        hmacSecret: 'shh', fetchImpl: fetch, now: () => 0,
    });
    const result = await store.get({ documentId: 'doc-1' });
    assert.equal(result, null,
        'unrecognized doc_type must be treated as a tier-2 miss (defensive against schema drift)');
});

test('db-store: rejects response with non-object extraction_json (silent miss)', async () => {
    const { fetch } = fakeFetchOk({
        status: 'ok',
        doc_type: 'lab_pdf',
        extraction_json: 'a string',
    });
    const store = buildHttpExtractionDbStore({
        endpointBaseUrl: 'https://example/openemr',
        hmacSecret: 'shh', fetchImpl: fetch, now: () => 0,
    });
    const result = await store.get({ documentId: 'doc-1' });
    assert.equal(result, null);
});

void b64url; // exported for symmetry with the production helper, not used here
