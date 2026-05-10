/**
 * Modern Dashboard SPA — home (Slice 1 shell).
 *
 * This is intentionally minimal: a placeholder for the patient picker
 * (Slice 5) and the patient route (`/patient/[id]`, Slice 6). Slice 1's
 * job is to prove the Next.js → static-export → Apache pipeline works
 * end-to-end. Subsequent slices replace this with real functionality.
 *
 * The query-string handling for `openemr_pid` is wired now (vs. later)
 * so the demographics-page button injected by Bootstrap.php has
 * something to land on. The actual pid → FHIR-Patient.id resolution
 * happens in Slice 5 once OAuth is in place; for now we just preserve
 * the param so a click from the demographics button doesn't lose
 * context.
 */
'use client';

import { Suspense } from 'react';
import { useSearchParams } from 'next/navigation';

function Inner() {
    const params = useSearchParams();
    const openemrPid = params.get('openemr_pid');
    return (
        <main
            style={{
                minHeight: '100vh',
                padding: '32px',
                fontFamily:
                    'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
            }}
        >
            <header style={{ marginBottom: 24 }}>
                <h1 style={{ fontSize: 28, margin: 0 }}>Modern Patient Dashboard</h1>
                <p style={{ color: '#6c757d', marginTop: 4 }}>
                    OpenEMR · Next.js SPA shell · Q12 Slice 1
                </p>
            </header>
            <section
                style={{
                    border: '1px solid #dee2e6',
                    borderRadius: 8,
                    padding: 16,
                    background: '#f8f9fa',
                }}
            >
                <strong>Patient picker placeholder.</strong>
                {openemrPid !== null && openemrPid !== '' ? (
                    <p style={{ marginTop: 8 }}>
                        Linked from OpenEMR <code>pid={openemrPid}</code>. The Slice-5 picker
                        will resolve this to a FHIR Patient id and navigate.
                    </p>
                ) : (
                    <p style={{ marginTop: 8 }}>
                        Open a patient via the menu or the demographics-page link. Subsequent
                        slices add the OAuth flow + FHIR cards.
                    </p>
                )}
            </section>
        </main>
    );
}

export default function Page() {
    // useSearchParams requires a Suspense boundary in the static-export
    // build path; without it, `next build` fails with
    // "useSearchParams() should be wrapped in a suspense boundary".
    return (
        <Suspense fallback={null}>
            <Inner />
        </Suspense>
    );
}
