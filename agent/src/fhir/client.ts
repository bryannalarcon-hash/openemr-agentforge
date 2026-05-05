/**
 * OpenEmrFhirClient — the §4.10 FhirClient implementation.
 *
 * Read-only by construction:
 *   - The only public methods (fetchSummaryBundle / fetchResource / search)
 *     route through ReadOnlyFhirHttpClient, which throws synchronously on
 *     any non-GET/HEAD method before any network call.
 *   - fetchResource accepts an optional method override solely so the
 *     pre-network safety check can be exercised by tests; the default is
 *     GET and any non-read verb throws before reaching the wire.
 *
 * Never constructs SQL. Never issues writes. The 7-fetch composite per
 * ARCHITECTURE.md §3.1 is implemented in fetchSummaryBundle:
 *   1. Patient/{id}
 *   2. Condition?patient={id}
 *   3. MedicationRequest?patient={id}
 *   4. AllergyIntolerance?patient={id}
 *   5. Observation?patient={id}
 *   6. Encounter?patient={id}
 *   7. DocumentReference?patient={id}
 *
 * @package   AgentForge
 */

import { UpstreamError } from '../types/errors.ts';
import type { FhirClient } from '../types/fhir-client.ts';
import type { RawBundle } from '../types/fhir.ts';
import type { PatientId } from '../types/ids.ts';
import type { Tracer } from '../types/observability.ts';

import { assertReadOnlyMethod, ReadOnlyFhirHttpClient, type FhirHttpClient } from './http.ts';

export interface OpenEmrFhirClientOptions {
  /** Either a fully-constructed http client or the options needed to build one. */
  readonly http?: FhirHttpClient;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  /**
   * Optional tracer — when supplied, each of the 7 resource fetches in
   * `fetchSummaryBundle` is wrapped in its own span so the Langfuse waterfall
   * shows which resource was slow. Omit in tests/mocks.
   */
  readonly tracer?: Tracer;
}

/**
 * The 7 resource types fetched per §3.1 in the order they're issued. Order
 * matters for assemblePatientBundle in tests that assert call sequence.
 */
export const SUMMARY_BUNDLE_RESOURCE_TYPES: ReadonlyArray<string> = [
  'Patient',
  'Condition',
  'MedicationRequest',
  'AllergyIntolerance',
  'Observation',
  'Encounter',
  'DocumentReference',
];

interface FhirResourceShape {
  readonly resourceType?: unknown;
}

function isBundle(value: unknown): value is RawBundle {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return v['resourceType'] === 'Bundle';
}

function wrapAsBundle(resource: unknown): RawBundle {
  return {
    resourceType: 'Bundle',
    type: 'collection',
    total: 1,
    entry: [{ resource }],
  };
}

export class OpenEmrFhirClient implements FhirClient {
  private readonly http: FhirHttpClient;
  private readonly tracer: Tracer | undefined;

  constructor(options: OpenEmrFhirClientOptions) {
    if (options.http) {
      this.http = options.http;
    } else if (options.baseUrl) {
      this.http = new ReadOnlyFhirHttpClient({
        baseUrl: options.baseUrl,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
    } else {
      throw new Error('OpenEmrFhirClient: provide either `http` or `baseUrl`');
    }
    this.tracer = options.tracer;
  }

  /**
   * Wrap an async resource fetch in a span if a tracer is configured;
   * otherwise just run it. Span name is `fhir.<resourceType>` so the Langfuse
   * waterfall shows per-resource timing for the 7-fetch summary bundle.
   */
  private async withResourceSpan<T>(
    resourceType: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.tracer === undefined) return fn();
    return this.tracer.span(
      `fhir.${resourceType}`,
      async (span) => {
        const start = Date.now();
        try {
          const result = await fn();
          span.setAttribute('durationMs', Date.now() - start);
          span.setStatus('ok');
          return result;
        } catch (err) {
          span.setAttribute('durationMs', Date.now() - start);
          // tracer.span auto-records 'error' from the thrown message; set our
          // domain-specific message (some non-Error throws fall back to a
          // generic label) before rethrowing for cleaner UI text.
          span.setStatus('error', err instanceof Error ? err.message : 'fhir_fetch_failed');
          throw err;
        }
      },
      { resourceType },
    );
  }

  /**
   * Fetch the 7-resource summary bundle for a patient. Issues the calls in
   * the documented order. Wraps the Patient response in a `searchset`-style
   * bundle so the return type is uniform across the 7 calls.
   */
  async fetchSummaryBundle(patientId: PatientId, token: string): Promise<RawBundle> {
    // Call 1 — Patient resource (read by id, not search). Wrapped in a
    // per-resource span so Langfuse shows which of the 7 fetches was slow.
    const patientBundle = await this.withResourceSpan('Patient', async () => {
      const patientRes = await this.http.request({
        method: 'GET',
        path: `Patient/${encodeURIComponent(patientId)}`,
        token,
      });
      if (patientRes.status === 404) {
        throw new UpstreamError(`Patient ${patientId} not found`);
      }
      this.assertOk(patientRes.status, `Patient/${patientId}`);
      return isBundle(patientRes.body) ? patientRes.body : wrapAsBundle(patientRes.body);
    });

    // Calls 2–7 — search by patient, fired in parallel via Promise.all.
    // Tolerant of per-resource 403/404: clinicians often have read access
    // to some resource types but not others (OpenEMR ACL is per-section),
    // and a missing/forbidden resource type for one patient should not
    // crash the whole briefing — we just exclude that section. Other
    // failures (5xx, network) still propagate so they're not silently
    // hidden. Each fetch keeps its own fhir.<ResourceType> span so the
    // waterfall still shows per-resource latency.
    const searchTypes = SUMMARY_BUNDLE_RESOURCE_TYPES.slice(1);
    const searches = await Promise.all(
      searchTypes.map((resourceType) =>
        this.withResourceSpan(resourceType, async () => {
          try {
            return await this.search(resourceType, { patient: patientId }, token);
          } catch (err) {
            // assertOk throws UpstreamError with the HTTP status in the
            // message; swallow 403/404 only.
            const msg = err instanceof Error ? err.message : String(err);
            if (/HTTP 40(3|4)\b/.test(msg)) {
              return { resourceType: 'Bundle', type: 'searchset', total: 0, entry: [] } as RawBundle;
            }
            throw err;
          }
        }),
      ),
    );

    // Combine everything into a single collection bundle. The caller
    // (typically assemblePatientBundle) destructures by resourceType.
    const combinedEntries: Array<{ resource: unknown }> = [];
    for (const entry of patientBundle.entry ?? []) {
      combinedEntries.push(entry);
    }
    for (const bundle of searches) {
      for (const entry of bundle.entry ?? []) {
        combinedEntries.push(entry);
      }
    }

    return {
      resourceType: 'Bundle',
      type: 'collection',
      total: combinedEntries.length,
      entry: combinedEntries,
    };
  }

  /**
   * Read-only single-resource fetch. The optional method override exists so
   * the read-only enforcement test surface can probe forbidden verbs;
   * production callers always omit it (defaults to GET).
   */
  async fetchResource<T = unknown>(
    resourceType: string,
    id: string,
    token: string,
    method: string = 'GET',
  ): Promise<T> {
    // Synchronous safety check before any network I/O.
    assertReadOnlyMethod(method);
    const res = await this.http.request({
      method: 'GET',
      path: `${encodeURIComponent(resourceType)}/${encodeURIComponent(id)}`,
      token,
    });
    if (res.status === 404) {
      throw new UpstreamError(`${resourceType}/${id} not found`);
    }
    this.assertOk(res.status, `${resourceType}/${id}`);
    return res.body as T;
  }

  /**
   * Search wrapper. Always returns a `searchset` bundle, even when the
   * upstream returns a single resource (defensive against partial OpenEMR
   * conformance).
   */
  async search<T = unknown>(
    resourceType: string,
    params: Record<string, string>,
    token: string,
  ): Promise<RawBundle> {
    void (null as T | null); // generic only used by the contract surface
    const res = await this.http.request({
      method: 'GET',
      path: encodeURIComponent(resourceType),
      query: params,
      token,
    });
    this.assertOk(res.status, `${resourceType}?${new URLSearchParams(params).toString()}`);
    if (isBundle(res.body)) {
      return res.body;
    }
    // Some servers return a single resource for narrow searches; lift it.
    if (typeof res.body === 'object' && res.body !== null) {
      const r = res.body as FhirResourceShape;
      if (typeof r.resourceType === 'string') {
        return wrapAsBundle(res.body);
      }
    }
    return { resourceType: 'Bundle', type: 'searchset', total: 0, entry: [] };
  }

  private assertOk(status: number, path: string): void {
    if (status >= 200 && status < 300) return;
    throw new UpstreamError(`FHIR ${path} returned HTTP ${status}`);
  }
}
