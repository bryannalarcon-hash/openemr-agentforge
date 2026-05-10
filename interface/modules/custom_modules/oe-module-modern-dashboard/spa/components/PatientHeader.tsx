/**
 * PatientHeader — top-of-dashboard card showing the patient's name,
 * DOB, sex, MRN, and active status. Renders three states:
 *
 *   - loading  → skeleton
 *   - error    → message + retry hint (per error kind)
 *   - data     → the header proper
 *
 * Slice 2 — first card to land. Subsequent cards mirror this shape.
 *
 * @package   ModernDashboard
 */
'use client';

import { useEffect } from 'react';

import { usePatient } from '../lib/use-fhir-resource';
import { useSpaTracer } from '../lib/use-spa-tracer';
import type { FhirPatient } from '../lib/fhir-client';
import { AskCoPilotButton } from './AskCoPilotButton';

function formatName(p: FhirPatient): string {
    const first = (p.name ?? [])[0];
    if (!first) return '(no name on record)';
    if (first.text && first.text.length > 0) return first.text;
    const family = first.family ?? '';
    const given = (first.given ?? []).join(' ');
    const composed = [given, family].filter((s) => s && s.length > 0).join(' ');
    return composed || '(no name on record)';
}

function formatMrn(p: FhirPatient): string | null {
    const idents = p.identifier ?? [];
    // Prefer an identifier with a `MR` (Medical Record) type code.
    for (const ident of idents) {
        const codes = ident.type?.coding ?? [];
        for (const c of codes) {
            if (c.code === 'MR' && ident.value) return ident.value;
        }
    }
    // Fall back to the first identifier with a non-empty value.
    for (const ident of idents) {
        if (ident.value && ident.value.length > 0) return ident.value;
    }
    return null;
}

function formatBirthDate(p: FhirPatient): string {
    if (!p.birthDate) return '—';
    // FHIR R4 birthDate is YYYY-MM-DD (or shorter). Render as-is — locale
    // formatting lives in a utility util when we add internationalization.
    return p.birthDate;
}

function formatSex(p: FhirPatient): string {
    if (!p.gender) return '—';
    const text = p.gender.charAt(0).toUpperCase() + p.gender.slice(1);
    return text;
}

const cardStyle: React.CSSProperties = {
    border: '1px solid #dee2e6',
    borderRadius: 12,
    padding: '20px 24px',
    background: '#ffffff',
    boxShadow: '0 1px 2px rgba(0,0,0,0.04)',
};

const fieldRowStyle: React.CSSProperties = {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 24,
    marginTop: 12,
    fontSize: 14,
    color: '#495057',
};

const fieldStyle: React.CSSProperties = {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
};

const labelStyle: React.CSSProperties = {
    fontSize: 11,
    fontWeight: 600,
    textTransform: 'uppercase',
    letterSpacing: '0.04em',
    color: '#6c757d',
};

interface PatientHeaderProps {
    readonly patientId: string;
    /** OpenEMR pid (passed through from the picker). Required for the
     *  "Ask Co-Pilot" button — the co-pilot tab is keyed off pid, not
     *  FHIR uuid. When null, the button is hidden. */
    readonly openemrPid?: string | null;
}

export function PatientHeader({ patientId, openemrPid = null }: PatientHeaderProps) {
    // Slice-3 telemetry: open a `fhir.Patient` child span around the
    // load. The root `page-mount` span and its flush are owned by the
    // page-level layout (Slice 6 will hoist this up); for now we
    // create a per-component tracer so the trace lands even when the
    // header is mounted standalone.
    const tracer = useSpaTracer('patient-header.mount', { patientId });
    const { data, isLoading, error, refetch } = usePatient(patientId);
    // Capture fetch lifecycle as a child span. We use a ref-style
    // closure so the span ends exactly once, regardless of re-renders.
    useEffect(() => {
        const span = tracer.start('fhir.Patient', {
            resourceType: 'Patient',
            patientId,
        });
        return () => {
            span.end();
        };
    }, [patientId, tracer]);
    useEffect(() => {
        if (data) {
            // Mark fetch success in the root span attrs.
            tracer.start('render.PatientHeader', { gender: data.gender ?? 'unknown' }).end();
        }
    }, [data, tracer]);

    if (isLoading) {
        return (
            <section
                aria-label="Patient header loading"
                data-testid="patient-header-loading"
                style={{ ...cardStyle, color: '#adb5bd' }}
            >
                <div style={{ height: 24, width: 240, background: '#e9ecef', borderRadius: 4 }} />
                <div style={fieldRowStyle}>
                    {[1, 2, 3, 4].map((k) => (
                        <div key={k} style={{ height: 16, width: 80, background: '#f1f3f5', borderRadius: 4 }} />
                    ))}
                </div>
            </section>
        );
    }

    if (error !== null && error !== undefined) {
        const kind = (error as { kind?: string }).kind ?? 'server';
        const message =
            kind === 'unauthorized' ? 'Authentication required — your session may have expired.'
            : kind === 'forbidden' ? 'You do not have permission to view this patient.'
            : kind === 'not_found' ? 'Patient not found.'
            : kind === 'network' ? 'Could not reach the FHIR server. Check your connection.'
            : 'The patient record could not be loaded.';
        return (
            <section
                role="alert"
                data-testid="patient-header-error"
                data-error-kind={kind}
                style={{ ...cardStyle, borderColor: '#f5c2c7', background: '#fff5f5', color: '#842029' }}
            >
                <strong>Patient header failed to load.</strong>
                <p style={{ marginTop: 8 }}>{message}</p>
                {kind !== 'unauthorized' && kind !== 'forbidden' && kind !== 'not_found' && (
                    <button
                        type="button"
                        onClick={() => refetch()}
                        style={{ marginTop: 8, padding: '6px 12px', borderRadius: 6, border: '1px solid #842029', background: 'transparent', color: '#842029', cursor: 'pointer' }}
                    >
                        Retry
                    </button>
                )}
            </section>
        );
    }

    if (!data) return null;

    return (
        <section
            aria-label="Patient header"
            data-testid="patient-header"
            data-patient-id={data.id}
            data-active={data.active === undefined ? 'unknown' : String(data.active)}
            style={cardStyle}
        >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 16 }}>
                <h2 style={{ margin: 0, fontSize: 24, fontWeight: 600 }} data-testid="patient-name">
                    {formatName(data)}
                </h2>
                {openemrPid !== null && openemrPid !== '' && (
                    <AskCoPilotButton openemrPid={openemrPid} />
                )}
            </div>
            <div style={fieldRowStyle}>
                <div style={fieldStyle}>
                    <span style={labelStyle}>DOB</span>
                    <span data-testid="patient-dob">{formatBirthDate(data)}</span>
                </div>
                <div style={fieldStyle}>
                    <span style={labelStyle}>Sex</span>
                    <span data-testid="patient-sex">{formatSex(data)}</span>
                </div>
                <div style={fieldStyle}>
                    <span style={labelStyle}>MRN</span>
                    <span data-testid="patient-mrn">{formatMrn(data) ?? '—'}</span>
                </div>
                <div style={fieldStyle}>
                    <span style={labelStyle}>Status</span>
                    <span data-testid="patient-active">
                        {data.active === false ? 'Inactive' : 'Active'}
                    </span>
                </div>
            </div>
        </section>
    );
}
