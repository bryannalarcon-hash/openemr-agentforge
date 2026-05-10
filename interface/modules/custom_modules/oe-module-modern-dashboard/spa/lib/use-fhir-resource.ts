/**
 * `useFhirResource` — TanStack Query hooks for the FHIR client.
 *
 * - `usePatient(id)` — single Patient resource (Slice 2).
 * - `useFhirSearch(resourceType, params)` — bundle search (Slices 5-7).
 *
 * @package   ModernDashboard
 */
'use client';

import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { useMemo } from 'react';

import {
    buildFhirClient,
    type FhirBundle,
    type FhirPatient,
    type FhirResourceType,
} from './fhir-client';
import { getToken } from './get-token';

function useClient() {
    return useMemo(() => buildFhirClient({ getToken }), []);
}

/**
 * Fetch a Patient resource by id. The query key is `['Patient', id]`
 * so multiple cards on the same patient share one fetch.
 */
export function usePatient(id: string | null): UseQueryResult<FhirPatient> {
    const client = useClient();
    return useQuery<FhirPatient>({
        queryKey: ['Patient', id],
        enabled: typeof id === 'string' && id.length > 0,
        queryFn: () => client.getPatient(id as string),
    });
}

/**
 * Fetch a FHIR Bundle. Query key includes the resource type and a
 * deterministic stringification of params so distinct searches keep
 * separate cache entries but identical searches dedupe.
 */
export function useFhirSearch<T>(
    resourceType: FhirResourceType,
    params: Record<string, string>,
    enabled: boolean = true,
): UseQueryResult<FhirBundle<T>> {
    const client = useClient();
    const stableKey = JSON.stringify(params);
    return useQuery<FhirBundle<T>>({
        queryKey: ['Bundle', resourceType, stableKey],
        enabled,
        queryFn: () => client.searchBundle<T>(resourceType, params),
    });
}
