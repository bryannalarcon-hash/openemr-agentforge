/**
 * `/patient/?id=<fhir-uuid>` route — single patient dashboard.
 *
 * Static-export-friendly: the route is a known path; the patient id
 * is read from a query param at runtime (vs. a path segment, which
 * Next.js's `output: 'export'` only generates for ids known at build
 * time).
 *
 * Slice 6 lays out the 5 required cards (Allergies, Problems, Meds,
 * Prescriptions, CareTeam) below the PatientHeader. Slice 7 adds
 * Encounters. Slice 8 wires the Ask-Co-Pilot button.
 *
 * @package   ModernDashboard
 */
'use client';

import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';
import Link from 'next/link';

import { PatientHeader } from '../../components/PatientHeader';
import { AllergiesCard } from '../../components/cards/AllergiesCard';
import { ProblemsCard } from '../../components/cards/ProblemsCard';
import { MedsCard } from '../../components/cards/MedsCard';
import { PrescriptionsCard } from '../../components/cards/PrescriptionsCard';
import { CareTeamCard } from '../../components/cards/CareTeamCard';
import { EncountersCard } from '../../components/cards/EncountersCard';
import { QueryProvider } from '../../lib/query-provider';
import { SpaTracerProvider } from '../../lib/SpaTracerContext';

function Inner() {
    const params = useSearchParams();
    const id = params.get('id');
    const openemrPid = params.get('openemr_pid');
    if (id === null || id === '') {
        return (
            <main style={{ padding: 32, fontFamily: 'system-ui, sans-serif' }}>
                <Link href="/" style={{ color: '#1a6dbf' }}>
                    ← Back to picker
                </Link>
                <p
                    role="alert"
                    data-testid="patient-page-missing-id"
                    style={{ marginTop: 16, color: '#842029' }}
                >
                    Missing <code>?id=</code> query parameter. Use the patient picker.
                </p>
            </main>
        );
    }
    return (
        <SpaTracerProvider rootName="page.patient" rootAttrs={{ patientId: id, openemrPid }}>
            <main
                style={{
                    minHeight: '100vh',
                    padding: '32px',
                    fontFamily:
                        'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
                    background: '#f8f9fa',
                }}
            >
                <Link
                    href="/"
                    style={{ display: 'inline-block', marginBottom: 16, fontSize: 14, color: '#1a6dbf' }}
                >
                    ← Back to picker
                </Link>
                <PatientHeader patientId={id} openemrPid={openemrPid} />
                <div
                    data-testid="patient-cards-grid"
                    style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
                        gap: 16,
                        marginTop: 16,
                    }}
                >
                    <AllergiesCard patientId={id} openemrPid={openemrPid} />
                    <ProblemsCard patientId={id} openemrPid={openemrPid} />
                    <MedsCard patientId={id} openemrPid={openemrPid} />
                    <PrescriptionsCard patientId={id} openemrPid={openemrPid} />
                    <CareTeamCard patientId={id} openemrPid={openemrPid} />
                    <EncountersCard patientId={id} openemrPid={openemrPid} />
                </div>
            </main>
        </SpaTracerProvider>
    );
}

export default function PatientPage() {
    return (
        <QueryProvider>
            <Suspense fallback={null}>
                <Inner />
            </Suspense>
        </QueryProvider>
    );
}
