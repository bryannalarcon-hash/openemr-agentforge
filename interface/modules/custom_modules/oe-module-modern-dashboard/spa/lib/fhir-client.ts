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

    async function fhirGet<T>(path: string, validate: (v: unknown) => v is T): Promise<T> {
        let token: string;
        try {
            token = await deps.getToken();
        } catch (err) {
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
            throw new FhirError(statusToKind(res.status), res.status, `HTTP ${res.status}`);
        }
        const body: unknown = await res.json();
        if (!validate(body)) {
            throw new FhirError(
                'server',
                res.status,
                `Unexpected response shape from ${path}`,
            );
        }
        return body;
    }

    return {
        getPatient: (id: string) => fhirGet<FhirPatient>(`/Patient/${encodeURIComponent(id)}`, isPatient),
        searchBundle: <T>(resourceType: FhirResourceType, params: Record<string, string>) => {
            const qs = new URLSearchParams(params).toString();
            const path = qs.length > 0 ? `/${resourceType}?${qs}` : `/${resourceType}`;
            return fhirGet<FhirBundle<T>>(path, isBundle as (v: unknown) => v is FhirBundle<T>);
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
