/**
 * `useCurrentPatient` — fetch the OpenEMR session's active pid + FHIR
 * uuid via the module's PHP endpoint.
 *
 * The endpoint relies on OpenEMR's UI session cookie (sent
 * automatically when the SPA is loaded inside the EHR), so no token
 * is required. When the user has no active patient (session pid = 0),
 * the endpoint returns `{}` and this hook returns `null`.
 *
 * Result is cached for the page lifetime — refetched only when the
 * user navigates back to the picker (the `enabled` flag controls
 * when the fetch fires).
 *
 * @package   ModernDashboard
 */
'use client';

import { useQuery, type UseQueryResult } from '@tanstack/react-query';

const ENDPOINT_PATH = '/interface/modules/custom_modules/oe-module-modern-dashboard/api/current-patient.php';

export interface CurrentPatientInfo {
    readonly pid: number;
    readonly fhirPatientId: string | null;
    readonly name: string | null;
}

export function useCurrentPatient(enabled: boolean = true): UseQueryResult<CurrentPatientInfo | null> {
    return useQuery<CurrentPatientInfo | null>({
        queryKey: ['current-patient'],
        enabled,
        staleTime: 30_000,
        queryFn: async () => {
            const res = await fetch(ENDPOINT_PATH, {
                method: 'GET',
                credentials: 'include',
                headers: { accept: 'application/json' },
            });
            if (!res.ok) return null;
            const body = (await res.json()) as Partial<CurrentPatientInfo>;
            if (typeof body.pid !== 'number' || body.pid <= 0) return null;
            return {
                pid: body.pid,
                fhirPatientId: typeof body.fhirPatientId === 'string' ? body.fhirPatientId : null,
                name: typeof body.name === 'string' ? body.name : null,
            };
        },
    });
}
