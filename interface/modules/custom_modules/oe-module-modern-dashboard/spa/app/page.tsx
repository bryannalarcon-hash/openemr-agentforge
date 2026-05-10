/**
 * Modern Dashboard SPA — home (Slice 5: real patient picker).
 *
 * Shows the PatientPicker — a paginated, client-search-filtered view
 * of the FHIR Patient resource. Clicking a row navigates to
 * `/patient/?id=<fhir-uuid>`.
 *
 * The `?openemr_pid=<pid>` param is preserved through the picker into
 * the patient page so the Slice-8 "Ask Co-Pilot" button has the
 * OpenEMR pid available without a second resolution round-trip.
 */
'use client';

import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';

import { PatientPicker } from '../components/PatientPicker';
import { QueryProvider } from '../lib/query-provider';
import { SpaTracerProvider } from '../lib/SpaTracerContext';

function Inner() {
    const params = useSearchParams();
    const openemrPid = params.get('openemr_pid');
    return (
        <SpaTracerProvider rootName="page.picker" rootAttrs={{ openemrPid }}>
        <main
            style={{
                minHeight: '100vh',
                padding: '32px',
                background: '#f8f9fa',
                fontFamily:
                    'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
            }}
        >
            <header style={{ marginBottom: 24 }}>
                <h1 style={{ fontSize: 28, margin: 0 }}>Modern Patient Dashboard</h1>
                <p style={{ color: '#6c757d', marginTop: 4 }}>
                    OpenEMR · Next.js SPA · pick a patient
                </p>
            </header>
            <PatientPicker openemrPid={openemrPid} />
        </main>
        </SpaTracerProvider>
    );
}

export default function Page() {
    return (
        <QueryProvider>
            <Suspense fallback={null}>
                <Inner />
            </Suspense>
        </QueryProvider>
    );
}
