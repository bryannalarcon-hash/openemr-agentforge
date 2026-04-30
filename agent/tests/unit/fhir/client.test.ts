/**
 * Unit tests for OpenEmrFhirClient. Covers:
 *   - read-only enforcement: POST/PUT/PATCH/DELETE all throw before
 *     reaching the HTTP layer
 *   - fetchSummaryBundle issues exactly the 7 documented requests in order
 *   - search wraps single-resource responses into searchset bundles
 *   - 4xx and 5xx propagate as UpstreamError after retries are exhausted
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { OpenEmrFhirClient, SUMMARY_BUNDLE_RESOURCE_TYPES } from '../../../src/fhir/client.ts';
import type { FhirHttpClient, FhirHttpRequest, FhirHttpResponse } from '../../../src/fhir/http.ts';
import { UpstreamError } from '../../../src/types/errors.ts';
import { patientId } from '../../../src/types/ids.ts';

class RecordingHttp implements FhirHttpClient {
  public readonly calls: FhirHttpRequest[] = [];
  private readonly responder: (req: FhirHttpRequest) => FhirHttpResponse | Error;
  constructor(responder: (req: FhirHttpRequest) => FhirHttpResponse | Error) {
    this.responder = responder;
  }
  async request(req: FhirHttpRequest): Promise<FhirHttpResponse> {
    this.calls.push(req);
    const r = this.responder(req);
    if (r instanceof Error) throw r;
    return r;
  }
}

const RAW_PATIENT = {
  resourceType: 'Patient',
  id: 'p-test',
  meta: { versionId: '1' },
};

function emptySearchBundle(): FhirHttpResponse {
  return {
    status: 200,
    body: { resourceType: 'Bundle', type: 'searchset', total: 0, entry: [] },
  };
}

test('fetchResource throws on POST before any network call', async () => {
  const http = new RecordingHttp(() => emptySearchBundle());
  const client = new OpenEmrFhirClient({ http });
  await assert.rejects(
    () => client.fetchResource('Patient', 'p-1', 'tok', 'POST'),
    /Read-only client: method POST not allowed/,
  );
  assert.equal(http.calls.length, 0);
});

test('fetchResource throws on PUT before any network call', async () => {
  const http = new RecordingHttp(() => emptySearchBundle());
  const client = new OpenEmrFhirClient({ http });
  await assert.rejects(
    () => client.fetchResource('Patient', 'p-1', 'tok', 'PUT'),
    /Read-only client: method PUT not allowed/,
  );
  assert.equal(http.calls.length, 0);
});

test('fetchResource throws on PATCH before any network call', async () => {
  const http = new RecordingHttp(() => emptySearchBundle());
  const client = new OpenEmrFhirClient({ http });
  await assert.rejects(
    () => client.fetchResource('Patient', 'p-1', 'tok', 'PATCH'),
    /Read-only client: method PATCH not allowed/,
  );
  assert.equal(http.calls.length, 0);
});

test('fetchResource throws on DELETE before any network call', async () => {
  const http = new RecordingHttp(() => emptySearchBundle());
  const client = new OpenEmrFhirClient({ http });
  await assert.rejects(
    () => client.fetchResource('Patient', 'p-1', 'tok', 'DELETE'),
    /Read-only client: method DELETE not allowed/,
  );
  assert.equal(http.calls.length, 0);
});

test('fetchSummaryBundle issues exactly the 7 documented FHIR requests in order', async () => {
  const http = new RecordingHttp((req) => {
    if (req.path.startsWith('Patient/')) {
      return { status: 200, body: RAW_PATIENT };
    }
    return emptySearchBundle();
  });
  const client = new OpenEmrFhirClient({ http });
  const bundle = await client.fetchSummaryBundle(patientId('p-test'), 'tok');

  assert.equal(http.calls.length, 7, 'exactly 7 FHIR fetches');

  // First call is Patient/{id}; remaining 6 are searches.
  assert.equal(http.calls[0]!.path, 'Patient/p-test');
  const expectedSearchTypes = SUMMARY_BUNDLE_RESOURCE_TYPES.slice(1);
  for (let i = 1; i < 7; i++) {
    const call = http.calls[i]!;
    assert.equal(
      call.path,
      encodeURIComponent(expectedSearchTypes[i - 1]!),
      `call ${i} hits ${expectedSearchTypes[i - 1]}`,
    );
    assert.deepEqual(call.query, { patient: 'p-test' });
  }

  // All seven calls must use the same token.
  for (const c of http.calls) {
    assert.equal(c.token, 'tok');
  }

  assert.equal(bundle.resourceType, 'Bundle');
  assert.equal((bundle.entry ?? []).length, 1, 'patient resource included');
});

test('fetchSummaryBundle propagates 5xx upstream errors as UpstreamError', async () => {
  const http = new RecordingHttp((req) => {
    if (req.path.startsWith('Patient/')) {
      return { status: 503, body: 'down' };
    }
    return emptySearchBundle();
  });
  const client = new OpenEmrFhirClient({ http });
  await assert.rejects(
    () => client.fetchSummaryBundle(patientId('p-test'), 'tok'),
    UpstreamError,
  );
});

test('fetchResource returns the resource body on 200', async () => {
  const http = new RecordingHttp(() => ({ status: 200, body: RAW_PATIENT }));
  const client = new OpenEmrFhirClient({ http });
  const result = await client.fetchResource<{ resourceType: string }>('Patient', 'p-test', 'tok');
  assert.equal(result.resourceType, 'Patient');
});

test('fetchResource throws UpstreamError on 404', async () => {
  const http = new RecordingHttp(() => ({ status: 404, body: null }));
  const client = new OpenEmrFhirClient({ http });
  await assert.rejects(
    () => client.fetchResource('Patient', 'missing', 'tok'),
    UpstreamError,
  );
});

test('search wraps single-resource responses into a searchset bundle', async () => {
  const http = new RecordingHttp(() => ({ status: 200, body: RAW_PATIENT }));
  const client = new OpenEmrFhirClient({ http });
  const bundle = await client.search('Patient', { _id: 'p-test' }, 'tok');
  assert.equal(bundle.resourceType, 'Bundle');
  assert.equal(bundle.entry?.length, 1);
});
