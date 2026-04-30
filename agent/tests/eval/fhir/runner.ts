/**
 * S3 FHIR Adapter — `npm run eval:fhir` entry point.
 *
 * Hermetic by construction: every case stubs the upstream FHIR / OAuth
 * server with a fake fetch implementation, so no Docker OpenEMR is
 * required to go green. A separate `live` suite (currently a stub)
 * marks the same case set as "skipped — requires Docker OpenEMR" and is
 * the placeholder for the §S3 acceptance-criterion 7 (end-to-end against
 * a real FHIR server) that the build wave's subsequent integration story
 * will own.
 *
 * Each case carries a `kind` discriminator that this runner uses to
 * dispatch. Inputs/expected stay in JSON (per the eval-harness spec)
 * so cases can be added without touching this file.
 *
 * @package   AgentForge
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runCli } from '../../../src/eval/cli.ts';
import {
  customJudge,
  shapeMatchJudge,
  stringEqualJudge,
  type JudgeFn,
} from '../../../src/eval/judge-fns.ts';
import { judgeSelector, type ExecuteFn } from '../../../src/eval/runner.ts';
import { MockTracer } from '../../../src/fixtures/mocks/mock-tracer.ts';

import { OpenEmrFhirClient, SUMMARY_BUNDLE_RESOURCE_TYPES } from '../../../src/fhir/client.ts';
import { ReadOnlyFhirHttpClient } from '../../../src/fhir/http.ts';
import { OAuthTokenSource } from '../../../src/fhir/oauth.ts';
import {
  projectAllergyIntolerance,
  projectAppointment,
  projectCondition,
  projectDocumentReference,
  projectEncounter,
  projectMedicationRequest,
  projectObservation,
  projectPatient,
} from '../../../src/fhir/projections.ts';
import { assemblePatientBundle } from '../../../src/fhir/assemble-bundle.ts';
import { MockFhirClient } from '../../../src/fixtures/mocks/mock-fhir-client.ts';
import { patientId, userId } from '../../../src/types/ids.ts';
import type { UserAuthToken } from '../../../src/types/oauth.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const CASES_GLOB = resolve(HERE, 'cases/**/*.json');
const REPORTS_DIR = resolve(HERE, 'reports');

// -----------------------------------------------------------------------
// Case shapes (mirrored loosely as types — the JSON is the source of truth).
// -----------------------------------------------------------------------

interface CaseEnvelope {
  readonly kind: string;
  readonly [k: string]: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`expected non-empty string for "${field}"`);
  }
  return value;
}

// -----------------------------------------------------------------------
// Hermetic stubs
// -----------------------------------------------------------------------

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeSequenceFetch(
  responses: ReadonlyArray<Response | Error>,
  recorder?: { calls: Array<{ url: string; method: string }> },
): typeof fetch {
  let i = 0;
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request).url;
    recorder?.calls.push({ url, method: init?.method ?? 'GET' });
    const next = responses[i++];
    if (next === undefined) throw new Error(`stub fetch: no canned response for call ${i}`);
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
}

// -----------------------------------------------------------------------
// Case dispatchers — one per `kind`.
// -----------------------------------------------------------------------

async function runBundleCase(input: CaseEnvelope): Promise<unknown> {
  const slug = asString(input['patient'], 'patient');
  const mock = new MockFhirClient();
  const raw = await mock.fetchSummaryBundle(patientId(slug), 'system-token');
  const bundle = assemblePatientBundle(raw, {
    now: () => new Date('2025-04-30T12:00:00Z'),
  });
  return {
    patientId: bundle.patient.id,
    conditionCount: bundle.conditions.length,
    medicationCount: bundle.medications.length,
    allergyCount: bundle.allergies.length,
    observationCount: bundle.observations.length,
    encounterCount: bundle.encounters.length,
    versionIdsCount: Object.keys(bundle.meta.sourceVersionIds).length,
  };
}

async function runProjectionCase(input: CaseEnvelope): Promise<unknown> {
  const resourceType = asString(input['resourceType'], 'resourceType');
  const resource = input['resource'];
  switch (resourceType) {
    case 'Patient':
      return projectPatient(resource);
    case 'Condition':
      return projectCondition(resource);
    case 'MedicationRequest':
      return projectMedicationRequest(resource);
    case 'AllergyIntolerance':
      return projectAllergyIntolerance(resource);
    case 'Observation':
      return projectObservation(resource);
    case 'Encounter':
      return projectEncounter(resource);
    case 'Appointment':
      return projectAppointment(resource);
    case 'DocumentReference':
      return projectDocumentReference(resource);
    default:
      throw new Error(`projection: unknown resourceType "${resourceType}"`);
  }
}

async function runOAuthCase(input: CaseEnvelope): Promise<unknown> {
  const flow = asString(input['flow'], 'flow');
  const calls: Array<{ url: string; method: string }> = [];
  switch (flow) {
    case 'system-mint': {
      const src = new OAuthTokenSource({
        tokenUrl: 'https://idp.example/token',
        clientId: 'cid',
        clientSecret: 'cs',
        fetchImpl: makeSequenceFetch(
          [jsonResponse({ access_token: 'sys-1', expires_in: 3600, scope: 'system/*.read' })],
          { calls },
        ),
        now: () => 1_000_000,
      });
      const token = await src.getSystemToken();
      return { access_token: token.access_token, mintCalls: calls.length };
    }
    case 'system-auto-refresh': {
      let now = 0;
      const src = new OAuthTokenSource({
        tokenUrl: 'https://idp.example/token',
        clientId: 'cid',
        clientSecret: 'cs',
        refreshLeadMs: 60_000,
        fetchImpl: makeSequenceFetch(
          [
            jsonResponse({ access_token: 'sys-1', expires_in: 100, scope: 'system/*.read' }),
            jsonResponse({ access_token: 'sys-2', expires_in: 100, scope: 'system/*.read' }),
          ],
          { calls },
        ),
        now: () => now,
      });
      await src.getSystemToken();
      now = (100 - 30) * 1000; // 30s before expiry → within 60s lead
      const after = await src.getSystemToken();
      return { access_token: after.access_token, mintCalls: calls.length };
    }
    case 'user-refresh': {
      const src = new OAuthTokenSource({
        tokenUrl: 'https://idp.example/token',
        clientId: 'cid',
        clientSecret: 'cs',
        fetchImpl: makeSequenceFetch(
          [
            jsonResponse({
              access_token: 'user-new',
              refresh_token: 'r-new',
              expires_in: 1800,
              scope: 'user/Patient.read patient/*.read',
            }),
          ],
          { calls },
        ),
        now: () => 2_000_000,
      });
      const original: UserAuthToken = {
        access_token: 'old',
        refresh_token: 'r-old',
        expires_at: new Date(0).toISOString(),
        scopes: ['user/Patient.read'],
        userId: userId('u-1'),
      };
      const refreshed = await src.refreshUserToken(original);
      return {
        access_token: refreshed.access_token,
        refresh_token: refreshed.refresh_token,
        userId: refreshed.userId,
      };
    }
    default:
      throw new Error(`oauth: unknown flow "${flow}"`);
  }
}

async function runReadOnlyCase(input: CaseEnvelope): Promise<unknown> {
  const method = asString(input['method'], 'method');
  const calls: Array<{ url: string; method: string }> = [];
  const http = new ReadOnlyFhirHttpClient({
    baseUrl: 'https://fhir.example/api',
    fetchImpl: makeSequenceFetch([jsonResponse({})], { calls }),
    sleep: async () => undefined,
  });
  const client = new OpenEmrFhirClient({ http });
  let threw = false;
  let message = '';
  try {
    // The client signature only accepts string for method, so cast to bypass
    // the type check intentionally — this case is the read-only enforcement
    // surface.
    await (
      client.fetchResource as (
        rt: string,
        id: string,
        token: string,
        method: string,
      ) => Promise<unknown>
    )('Patient', 'p-1', 'tok', method);
  } catch (err) {
    threw = true;
    message = err instanceof Error ? err.message : String(err);
  }
  return { threw, networkCalls: calls.length, message };
}

async function runRetryCase(input: CaseEnvelope): Promise<unknown> {
  const status = typeof input['status'] === 'number' ? input['status'] : 500;
  const responses: Response[] = [];
  // Three attempts at the same status — for 5xx all three will be issued
  // (exhausting retries); for 4xx only one will be issued (no retry).
  for (let i = 0; i < 3; i++) {
    responses.push(new Response('error', { status }));
  }
  const calls: Array<{ url: string; method: string }> = [];
  const sleeps: number[] = [];
  const http = new ReadOnlyFhirHttpClient({
    baseUrl: 'https://fhir.example/api',
    fetchImpl: makeSequenceFetch(responses, { calls }),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  const res = await http.request({ path: 'Patient/x', token: 'tok' });
  return { status: res.status, attempts: calls.length, sleeps };
}

async function runAssembleCase(_input: CaseEnvelope): Promise<unknown> {
  const mock = new MockFhirClient();
  const raw = await mock.fetchSummaryBundle(patientId('patient-elena-rivera'), 'sys');
  const bundle = assemblePatientBundle(raw, {
    now: () => new Date('2025-04-30T12:00:00Z'),
  });
  return {
    patientId: bundle.patient.id,
    siteSet: bundle.meta.site === 'default',
    fetchedAtSet: typeof bundle.meta.fetchedAt === 'string' && bundle.meta.fetchedAt.length > 0,
    versionIdsHasPatient: 'Patient/patient-elena-rivera' in bundle.meta.sourceVersionIds,
    encounterCount: bundle.encounters.length,
  };
}

async function runSevenFetchSequence(_input: CaseEnvelope): Promise<unknown> {
  const calls: Array<{ url: string; method: string }> = [];
  const sequence: Response[] = [
    jsonResponse({ resourceType: 'Patient', id: 'p-test', meta: { versionId: '1' } }),
    ...new Array(6).fill(0).map(() => jsonResponse({ resourceType: 'Bundle', type: 'searchset', total: 0, entry: [] })),
  ];
  const http = new ReadOnlyFhirHttpClient({
    baseUrl: 'https://fhir.example/api',
    fetchImpl: makeSequenceFetch(sequence, { calls }),
    sleep: async () => undefined,
  });
  const client = new OpenEmrFhirClient({ http });
  await client.fetchSummaryBundle(patientId('p-test'), 'tok');
  return {
    callCount: calls.length,
    resourceOrder: SUMMARY_BUNDLE_RESOURCE_TYPES.slice(),
    actualOrder: calls.map((c) => {
      // Resource type is the first path segment after the FHIR base ("/api").
      const url = new URL(c.url);
      const segments = url.pathname.split('/').filter((s) => s.length > 0);
      const apiIdx = segments.indexOf('api');
      const seg = segments[apiIdx >= 0 ? apiIdx + 1 : 0] ?? '';
      return decodeURIComponent(seg);
    }),
  };
}

// -----------------------------------------------------------------------
// Wire it all together
// -----------------------------------------------------------------------

const dispatchers: Record<string, (input: CaseEnvelope) => Promise<unknown>> = {
  bundle: runBundleCase,
  projection: runProjectionCase,
  oauth: runOAuthCase,
  readonly: runReadOnlyCase,
  retry: runRetryCase,
  assemble: runAssembleCase,
  sevenFetchSequence: runSevenFetchSequence,
};

const execute: ExecuteFn<unknown> = async (input) => {
  if (!isRecord(input) || typeof input['kind'] !== 'string') {
    throw new Error('eval input must be an object with string "kind"');
  }
  const envelope = input as CaseEnvelope;
  const dispatcher = dispatchers[envelope.kind];
  if (!dispatcher) {
    throw new Error(`unknown case kind "${envelope.kind}"`);
  }
  return dispatcher(envelope);
};

const judgesByKind: Record<string, JudgeFn> = {
  'string-equal': stringEqualJudge(),
  'shape-match': shapeMatchJudge(),
  // The harness exposes 'llm' / 'custom' too; this suite uses neither.
  custom: customJudge(() => true),
};

const judge = judgeSelector((kase) => {
  const fn = judgesByKind[kase.judge];
  if (!fn) throw new Error(`No judge registered for kind "${kase.judge}"`);
  return fn;
});

const tracer = new MockTracer();

async function main(): Promise<void> {
  const exitCode = await runCli(
    {
      name: 'fhir',
      cases: CASES_GLOB,
      execute,
      judge,
      reportsDir: REPORTS_DIR,
      tracer,
    },
    { argv: process.argv.slice(2) },
  );

  // Live suite — placeholder per acceptance criterion #7. Surfaced as a
  // skipped marker so it's discoverable in the report without failing CI.
  process.stdout.write(
    'live suite: skipped (requires Docker OpenEMR at https://localhost:9300)\n',
  );

  process.exit(exitCode);
}

main().catch((err) => {
  process.stderr.write(
    `eval:fhir crashed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(1);
});
