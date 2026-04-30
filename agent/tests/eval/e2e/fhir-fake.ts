/**
 * Fixture-backed `fetch` impl that fakes:
 *   - OAuth2 `/oauth2/{site}/token` (system token + refresh)
 *   - OAuth2 `/oauth2/{site}/introspect` (S11 auth middleware)
 *   - FHIR `Patient/{id}` (used by both ACL gate and S3 fetchSummaryBundle)
 *   - FHIR `Patient/{id}/...` searches (`Condition?patient=...` etc.)
 *   - FHIR `{ResourceType}/{id}` direct reads (used by S6 verification)
 *
 * Reads from the same patient JSON fixtures S5/S9 already consume so we
 * have a single source of truth for clinical data across all evals.
 *
 * @package   AgentForge
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(HERE, '..', '..', '..', 'src', 'fixtures', 'patients');

const FIXTURE_FILES: Record<string, string> = {
  'patient-elena-rivera': 'patient-elena-rivera.json',
  'patient-marcus-chen': 'patient-marcus-chen.json',
  'patient-aisha-okafor': 'patient-aisha-okafor.json',
  'patient-david-park': 'patient-david-park.json',
  'patient-test-empty': 'patient-test-empty.json',
};

interface RawBundle {
  resourceType: 'Bundle';
  type: string;
  total?: number;
  entry?: Array<{ resource: { resourceType?: string; id?: string; [k: string]: unknown } }>;
}

const bundleCache = new Map<string, RawBundle>();

function loadBundle(patientId: string): RawBundle | null {
  if (bundleCache.has(patientId)) {
    return bundleCache.get(patientId) ?? null;
  }
  const filename = FIXTURE_FILES[patientId];
  if (filename === undefined) return null;
  const raw = readFileSync(join(FIXTURE_DIR, filename), 'utf8');
  const bundle = JSON.parse(raw) as RawBundle;
  bundleCache.set(patientId, bundle);
  return bundle;
}

function loadAllBundles(): RawBundle[] {
  return Object.keys(FIXTURE_FILES)
    .map((p) => loadBundle(p))
    .filter((b): b is RawBundle => b !== null);
}

function findResource(
  resourceType: string,
  id: string,
): { resourceType?: string; id?: string; [k: string]: unknown } | null {
  for (const bundle of loadAllBundles()) {
    for (const entry of bundle.entry ?? []) {
      const r = entry.resource;
      if (r.resourceType === resourceType && r.id === id) {
        return r;
      }
    }
  }
  return null;
}

function findPatientByResourceId(resourceId: string): RawBundle | null {
  // Direct lookup first.
  const direct = loadBundle(resourceId);
  if (direct !== null) return direct;
  return null;
}

function searchByPatient(resourceType: string, patientId: string): RawBundle {
  const patientBundle = findPatientByResourceId(patientId);
  const entries: Array<{ resource: { resourceType?: string; id?: string; [k: string]: unknown } }> = [];
  if (patientBundle !== null) {
    for (const entry of patientBundle.entry ?? []) {
      const r = entry.resource;
      if (r.resourceType === resourceType) {
        entries.push({ resource: r });
      }
    }
  }
  return {
    resourceType: 'Bundle',
    type: 'searchset',
    total: entries.length,
    entry: entries,
  };
}

export interface FakeFhirOptions {
  /**
   * Patient IDs the caller is authorized to view. Anything outside this set
   * yields 403 from `Patient/{id}` (the ACL gate path). Default: all known
   * fixture patients are authorized.
   */
  readonly aclAllowList?: ReadonlyArray<string>;
  /**
   * If true, the FHIR endpoint returns 401 once before the next call
   * succeeds — exercises the S3/S11 token-refresh path.
   */
  readonly oneTime401?: boolean;
}

interface FakeFhirState {
  oneTime401Pending: boolean;
  callCount: number;
  oauthCallCount: number;
  introspectCallCount: number;
}

/**
 * Build a fetch impl that fakes OpenEMR. Tracks call counts for assertions.
 */
export function buildFakeFhirFetch(options: FakeFhirOptions = {}): {
  fetch: typeof fetch;
  state: FakeFhirState;
} {
  const aclAllow = new Set(options.aclAllowList ?? Object.keys(FIXTURE_FILES));
  const state: FakeFhirState = {
    oneTime401Pending: options.oneTime401 === true,
    callCount: 0,
    oauthCallCount: 0,
    introspectCallCount: 0,
  };

  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlString = typeof input === 'string' ? input : input.toString();
    const url = new URL(urlString);
    const path = url.pathname;
    const method = init?.method ?? 'GET';

    // OAuth2 token endpoint.
    if (path.endsWith('/token')) {
      state.oauthCallCount += 1;
      const body = JSON.stringify({
        access_token: `fake-token-${state.oauthCallCount}`,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'system/*.read',
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    }

    // OAuth2 introspect endpoint (used by S11 auth middleware).
    if (path.endsWith('/introspect')) {
      state.introspectCallCount += 1;
      const params = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
      const token = params.get('token') ?? '';
      // Inactive tokens echo back inactive=true; everything else active.
      if (token === 'inactive') {
        return new Response(JSON.stringify({ active: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      // Convention: token like 'user-XYZ:patient-PID' → carries patient context.
      const parts = token.split(':');
      const sub = parts[0] ?? 'user-test';
      const patientPart = parts.find((p) => p.startsWith('patient-'));
      const body: Record<string, unknown> = { active: true, sub };
      if (patientPart !== undefined) body['patient'] = patientPart;
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    // FHIR endpoints — everything else.
    state.callCount += 1;

    if (state.oneTime401Pending) {
      state.oneTime401Pending = false;
      return new Response(JSON.stringify({ error: 'unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }

    // Path shape: .../fhir/{ResourceType}[/id]
    const segments = path.split('/').filter((s) => s.length > 0);
    // Find the last segment that looks like a resourceType (capital letter start).
    let rtIdx = -1;
    for (let i = segments.length - 1; i >= 0; i--) {
      const seg = segments[i];
      if (seg !== undefined && /^[A-Z][A-Za-z]+$/.test(seg)) {
        rtIdx = i;
        break;
      }
    }
    if (rtIdx === -1) {
      return new Response(JSON.stringify({ error: 'not_found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    const resourceType = segments[rtIdx] as string;
    const idSegment: string | undefined = segments[rtIdx + 1];

    void method;

    // Search by patient: GET .../{ResourceType}?patient={id}
    if (idSegment === undefined) {
      const patient = url.searchParams.get('patient') ?? '';
      const bundle = searchByPatient(resourceType, patient);
      return new Response(JSON.stringify(bundle), {
        status: 200,
        headers: { 'content-type': 'application/fhir+json' },
      });
    }

    // Direct read.
    if (resourceType === 'Patient') {
      // ACL gate path: returns 200 if allowed, 403 if not.
      if (!aclAllow.has(idSegment)) {
        return new Response(JSON.stringify({ error: 'forbidden' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }
      const bundle = loadBundle(idSegment);
      if (bundle === null) {
        return new Response(JSON.stringify({ error: 'not_found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      // The Patient resource itself is the first entry of the patient bundle.
      const patientResource = bundle.entry?.[0]?.resource ?? null;
      if (patientResource === null) {
        return new Response(JSON.stringify({ error: 'not_found' }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(patientResource), {
        status: 200,
        headers: { 'content-type': 'application/fhir+json' },
      });
    }

    // Other resources by id (used by S6 verification re-fetch).
    const resource = findResource(resourceType, idSegment);
    if (resource === null) {
      return new Response(JSON.stringify({ error: 'not_found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify(resource), {
      status: 200,
      headers: { 'content-type': 'application/fhir+json' },
    });
  }) as unknown as typeof fetch;

  return { fetch: fakeFetch, state };
}
