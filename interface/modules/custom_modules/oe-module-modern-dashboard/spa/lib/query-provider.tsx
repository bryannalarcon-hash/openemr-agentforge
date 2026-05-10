/**
 * TanStack Query provider — in-memory cache, no persistence.
 *
 * Cache keys are tuples `[resourceType, id]` so cards on the same
 * patient share fetches naturally (e.g. PatientHeader + the future
 * AllergiesCard both keyed off the patient id will dedupe).
 *
 * @package   ModernDashboard
 */
'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useState } from 'react';

export function QueryProvider({ children }: { readonly children: ReactNode }) {
    // Single client instance per browser session. useState ensures the
    // client is stable across re-renders (creating in render would
    // discard the cache on every parent update).
    const [client] = useState(
        () =>
            new QueryClient({
                defaultOptions: {
                    queries: {
                        // FHIR resources change rarely from the SPA's
                        // perspective (the patient summary card data is
                        // updated by clinicians elsewhere). 60s stale
                        // window is long enough to keep navigating
                        // between cards from re-fetching, short enough
                        // that a clinician returning after edits sees
                        // fresh data on the next click.
                        staleTime: 60_000,
                        retry: (failureCount, error: unknown) => {
                            // Don't retry auth failures or 404s — the
                            // user needs to re-authenticate or the
                            // resource genuinely doesn't exist.
                            if (typeof error === 'object' && error !== null && 'kind' in error) {
                                const kind = (error as { kind: string }).kind;
                                if (kind === 'unauthorized' || kind === 'forbidden' || kind === 'not_found') {
                                    return false;
                                }
                            }
                            return failureCount < 2;
                        },
                    },
                },
            }),
    );
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
