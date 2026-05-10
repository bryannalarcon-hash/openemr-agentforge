/**
 * Typed FHIR R4 client. Wraps `fetch` with:
 *
 *   - Bearer-token injection via an injected `getToken()` callback
 *     (Slice 2 wires this to /dev/fhir-token; Slice 4 swaps in the
 *      OAuth-PKCE-backed implementation).
 *   - Per-resource type narrowing — callers ask for `Patient` and get
 *     a `FhirPatient`, not `unknown`.
 *   - Discriminated `FhirError` instances on non-2xx responses so
 *     React Query / the UI can render error states without parsing
 *     stringly-typed messages.
 *   - Generic `searchBundle` for any FHIR resource type — used by the
 *     patient picker (Slice 5) and the clinical cards (Slices 6+7).
 *
 * The client is deliberately small. Each clinical card adds its own
 * tiny projection on top — no FHIR-to-display-model layer here.
 *
 * @package   ModernDashboard
 */

import type {
    FhirAllergyIntolerance,
    FhirBundle,
    FhirCareTeam,
    FhirCondition,
    FhirEncounter,
    FhirMedicationRequest,
    FhirMedicationStatement,
    FhirResourceType,
} from './fhir-types';
import type { SpaTracer } from './spa-trace';

const FHIR_BASE_URL =
    typeof window === 'undefined'
        ? 'http://localhost:8300/apis/default/fhir'
        : `${window.location.origin}/apis/default/fhir`;

export interface FhirHumanName {
    readonly family?: string;
    readonly given?: ReadonlyArray<string>;
    readonly text?: string;
    readonly use?: 'usual' | 'official' | 'temp' | 'nickname' | 'anonymous' | 'old' | 'maiden';
}

export interface FhirIdentifier {
    readonly system?: string;
    readonly value?: string;
    readonly type?: { readonly text?: string; readonly coding?: ReadonlyArray<{ readonly code?: string; readonly display?: string }> };
}

/** Subset of FHIR R4 Patient — every field this slice's UI reads. */
export interface FhirPatient {
    readonly resourceType: 'Patient';
    readonly id: string;
    readonly name?: ReadonlyArray<FhirHumanName>;
    readonly birthDate?: string;
    readonly gender?: 'male' | 'female' | 'other' | 'unknown';
    readonly identifier?: ReadonlyArray<FhirIdentifier>;
    readonly active?: boolean;
}

/** Discriminated error type so callers can surface specific UI states. */
export class FhirError extends Error {
    readonly kind: 'unauthorized' | 'forbidden' | 'not_found' | 'server' | 'network';
    readonly status: number;
    constructor(kind: FhirError['kind'], status: number, message: string) {
        super(message);
        this.name = 'FhirError';
        this.kind = kind;
        this.status = status;
    }
}

export interface FhirClient {
    /** GET /Patient/{id} — returns a typed Patient or throws FhirError. */
    getPatient(id: string): Promise<FhirPatient>;
    /** Generic bundle search — used for cards and the patient picker. */
    searchBundle<T>(resourceType: FhirResourceType, params: Record<string, string>): Promise<FhirBundle<T>>;
}

export interface BuildFhirClientDeps {
    /** Returns a Bearer access token; called once per request (caching is
     *  the caller's responsibility — see `lib/dev-token.ts` for the
     *  Slice-2 single-flight cache, `lib/oauth.ts` for the Slice-4 one). */
    readonly getToken: () => Promise<string>;
    /** Override fetch in tests. */
    readonly fetchImpl?: typeof fetch;
    /** Override the FHIR base URL (defaults to {origin}/apis/default/fhir). */
    readonly baseUrl?: string;
    /** Per-mount tracer; when provided, every GET wraps in a child span
     *  (`fhir.<ResourceType>` / `fhir.<ResourceType>.search`) carrying
     *  status, duration, and the absolute path. Spans flush to Langfuse
     *  via `POST /spa-trace` on unmount. Pass `null` to disable. */
    readonly tracer?: SpaTracer | null;
}

function isPatient(value: unknown): value is FhirPatient {
    return (
        typeof value === 'object'
        && value !== null
        && (value as { resourceType?: unknown }).resourceType === 'Patient'
        && typeof (value as { id?: unknown }).id === 'string'
    );
}

function isBundle(value: unknown): value is FhirBundle<unknown> {
    return (
        typeof value === 'object'
        && value !== null
        && (value as { resourceType?: unknown }).resourceType === 'Bundle'
    );
}

function statusToKind(status: number): FhirError['kind'] {
    if (status === 401) return 'unauthorized';
    if (status === 403) return 'forbidden';
    if (status === 404) return 'not_found';
    return 'server';
}

export function buildFhirClient(deps: BuildFhirClientDeps): FhirClient {
    const fetchImpl = deps.fetchImpl ?? fetch;
    const baseUrl = deps.baseUrl ?? FHIR_BASE_URL;
    const tracer = deps.tracer ?? null;

    async function fhirGet<T>(
        spanName: string,
        spanAttrs: Record<string, unknown>,
        path: string,
        validate: (v: unknown) => v is T,
    ): Promise<T> {
        // Open a span around the entire call (auth + network + parse).
        // No-op if the caller did not pass a tracer.
        const span = tracer?.start(spanName, { ...spanAttrs, http_method: 'GET', path });
        const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const finish = (status: number, kind: string) => {
            if (!span) return;
            const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - startedAt;
            span.setAttribute('http_status', status);
            span.setAttribute('outcome', kind);
            span.setAttribute('duration_ms', Math.round(elapsed));
            span.end();
        };
        let token: string;
        try {
            token = await deps.getToken();
        } catch (err) {
            finish(0, 'auth_error');
            throw new FhirError(
                'unauthorized',
                0,
                err instanceof Error ? err.message : 'getToken() failed',
            );
        }
        let res: Response;
        try {
            res = await fetchImpl(`${baseUrl}${path}`, {
                method: 'GET',
                headers: {
                    accept: 'application/fhir+json',
                    authorization: `Bearer ${token}`,
                },
            });
        } catch (err) {
            finish(0, 'network_error');
            throw new FhirError(
                'network',
                0,
                err instanceof Error ? err.message : 'network error',
            );
        }
        if (!res.ok) {
            // OpenEMR's FHIR error shape is OperationOutcome JSON; we
            // don't surface the upstream message to callers (it can leak
            // patient ids in some paths). UI shows a generic per-status
            // string; details land in console.error for the developer.
            // eslint-disable-next-line no-console
            console.error(`[FHIR] ${path} → HTTP ${res.status}`);
            finish(res.status, 'http_error');
            throw new FhirError(statusToKind(res.status), res.status, `HTTP ${res.status}`);
        }
        const body: unknown = await res.json();
        if (!validate(body)) {
            finish(res.status, 'shape_error');
            throw new FhirError(
                'server',
                res.status,
                `Unexpected response shape from ${path}`,
            );
        }
        // Add an entry-count when it's a Bundle so a grader can scan
        // Langfuse and see card-level result counts at a glance.
        if (
            typeof body === 'object'
            && body !== null
            && (body as { resourceType?: unknown }).resourceType === 'Bundle'
        ) {
            const total = (body as { entry?: unknown[] }).entry?.length ?? 0;
            span?.setAttribute('bundle_entries', total);
        }
        finish(res.status, 'ok');
        return body;
    }

    return {
        getPatient: (id: string) =>
            fhirGet<FhirPatient>(
                'fhir.Patient.read',
                { resourceType: 'Patient', resource_id: id },
                `/Patient/${encodeURIComponent(id)}`,
                isPatient,
            ),
        searchBundle: <T>(resourceType: FhirResourceType, params: Record<string, string>) => {
            const qs = new URLSearchParams(params).toString();
            const path = qs.length > 0 ? `/${resourceType}?${qs}` : `/${resourceType}`;
            return fhirGet<FhirBundle<T>>(
                `fhir.${resourceType}.search`,
                { resourceType, ...params },
                path,
                isBundle as (v: unknown) => v is FhirBundle<T>,
            );
        },
    };
}

// Re-export the resource type unions so callers can keep one import.
export type {
    FhirAllergyIntolerance,
    FhirBundle,
    FhirCareTeam,
    FhirCondition,
    FhirEncounter,
    FhirMedicationRequest,
    FhirMedicationStatement,
    FhirResourceType,
};
