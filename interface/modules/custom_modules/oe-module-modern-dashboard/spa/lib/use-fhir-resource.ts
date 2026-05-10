/**
 * `useFhirResource` — TanStack Query hook for the FHIR client.
 *
 * Slice 2 ships only the Patient variant; Slice 6 widens to
 * AllergyIntolerance / Condition / MedicationStatement / etc.
 *
 * @package   ModernDashboard
 */
'use client';

import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { useMemo } from 'react';

import { buildFhirClient, type FhirPatient } from './fhir-client';
import { getDevToken } from './dev-token';

/**
 * Fetch a Patient resource by id. The query key is `['Patient', id]`
 * so multiple cards on the same patient share one fetch.
 */
export function usePatient(id: string | null): UseQueryResult<FhirPatient> {
    // The client is stateless; memoize so the QueryFn ref stays stable.
    const client = useMemo(() => buildFhirClient({ getToken: getDevToken }), []);
    return useQuery<FhirPatient>({
        queryKey: ['Patient', id],
        enabled: typeof id === 'string' && id.length > 0,
        queryFn: () => client.getPatient(id as string),
    });
}
