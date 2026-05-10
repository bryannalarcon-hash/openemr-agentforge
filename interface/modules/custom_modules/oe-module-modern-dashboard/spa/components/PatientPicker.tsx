/**
 * Patient picker — Slice 5.
 *
 * Lists Patient resources (`Patient?_count=50`) with a client-side
 * search filter (name / MRN substring). Click a row → navigate to
 * `/patient/?id=<fhir-uuid>`.
 *
 * The picker does not resolve OpenEMR `pid` → FHIR `Patient.id` — FHIR
 * has no first-class endpoint for the numeric pid. When the demographics
 * button hands off with `?openemr_pid=<pid>`, the picker surfaces a
 * banner asking the user to confirm the patient. (Future work: a small
 * non-FHIR pid→uuid endpoint on the agent.)
 *
 * @package   ModernDashboard
 */
'use client';

import { useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';

import { useFhirSearch } from '../lib/use-fhir-resource';
import { useCurrentPatient } from '../lib/use-current-patient';
import type { FhirPatient } from '../lib/fhir-client';
import type { FhirBundle } from '../lib/fhir-types';

function patientName(p: FhirPatient): string {
    const first = (p.name ?? [])[0];
    if (!first) return '(no name on record)';
    if (first.text && first.text.length > 0) return first.text;
    const family = first.family ?? '';
    const given = (first.given ?? []).join(' ');
    const composed = [given, family].filter((s) => s && s.length > 0).join(' ');
    return composed || '(no name on record)';
}

function patientMrn(p: FhirPatient): string {
    const idents = p.identifier ?? [];
    for (const i of idents) {
        const codes = i.type?.coding ?? [];
        for (const c of codes) {
            if (c.code === 'MR' && i.value) return i.value;
        }
    }
    for (const i of idents) {
        if (i.value && i.value.length > 0) return i.value;
    }
    return '—';
}

const tableStyle: React.CSSProperties = {
    width: '100%',
    borderCollapse: 'collapse',
    fontSize: 14,
};
const cellStyle: React.CSSProperties = {
    padding: '10px 12px',
    borderBottom: '1px solid #e9ecef',
    textAlign: 'left',
};
const headerCellStyle: React.CSSProperties = {
    ...cellStyle,
    color: '#6c757d',
    fontSize: 11,
    textTransform: 'uppercase',
    letterSpacing: '0.04em',
    fontWeight: 600,
    background: '#f8f9fa',
};

const inputStyle: React.CSSProperties = {
    width: '100%',
    padding: '8px 12px',
    border: '1px solid #ced4da',
    borderRadius: 6,
    fontSize: 14,
    marginBottom: 16,
};

interface PatientPickerProps {
    readonly openemrPid: string | null;
}

export function PatientPicker({ openemrPid }: PatientPickerProps) {
    const router = useRouter();
    const [query, setQuery] = useState('');
    const { data, isLoading, error, refetch } = useFhirSearch<FhirPatient>('Patient', { _count: '50' });
    const { data: active } = useCurrentPatient();
    const activeFhirId = active?.fhirPatientId ?? null;
    const activeOpenemrPid = active?.pid !== undefined && active.pid > 0 ? String(active.pid) : null;

    const rows = useMemo(() => {
        const bundle = data as FhirBundle<FhirPatient> | undefined;
        const entries = bundle?.entry ?? [];
        const patients: FhirPatient[] = [];
        for (const entry of entries) {
            if (entry.resource && entry.resource.resourceType === 'Patient') {
                patients.push(entry.resource);
            }
        }
        const filtered = query.trim().length === 0
            ? patients
            : (() => {
                const q = query.trim().toLowerCase();
                return patients.filter((p) => {
                    const name = patientName(p).toLowerCase();
                    const mrn = patientMrn(p).toLowerCase();
                    return name.includes(q) || mrn.includes(q);
                });
            })();
        // If the OpenEMR session has an active patient, hoist that
        // row to the top so the clinician sees their current chart
        // first. Falls through cleanly when activeFhirId is null
        // (no session pid) or the active patient is not in the
        // search-filtered result set.
        if (activeFhirId === null) return filtered;
        const activeIdx = filtered.findIndex((p) => p.id === activeFhirId);
        if (activeIdx <= 0) return filtered;
        const reordered = filtered.slice();
        const [pinned] = reordered.splice(activeIdx, 1);
        if (pinned !== undefined) reordered.unshift(pinned);
        return reordered;
    }, [data, query, activeFhirId]);

    function open(id: string) {
        const params = new URLSearchParams({ id });
        // Prefer the URL-supplied pid (from the demographics-button
        // handoff), fall back to the session-resolved pid for the
        // active patient. Either way the patient page receives a pid
        // for the Ask-Co-Pilot button + the per-card edit links.
        const effectivePid = openemrPid !== null && openemrPid !== ''
            ? openemrPid
            : (id === activeFhirId ? activeOpenemrPid : null);
        if (effectivePid !== null && effectivePid !== '') params.set('openemr_pid', effectivePid);
        router.push(`/patient/?${params.toString()}`);
    }

    return (
        <section data-testid="patient-picker" style={{ background: '#ffffff', border: '1px solid #dee2e6', borderRadius: 12, padding: 24 }}>
            {openemrPid !== null && openemrPid !== '' && (
                <div
                    role="status"
                    data-testid="picker-pid-banner"
                    style={{
                        background: '#e7f3ff',
                        border: '1px solid #bcdcff',
                        color: '#0b4d80',
                        padding: '8px 12px',
                        borderRadius: 8,
                        marginBottom: 16,
                        fontSize: 13,
                    }}
                >
                    Linked from OpenEMR <code>pid={openemrPid}</code>. Confirm the patient below.
                </div>
            )}
            <input
                type="text"
                placeholder="Search by name or MRN…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                style={inputStyle}
                data-testid="picker-search"
                aria-label="Search patients"
            />
            {isLoading && <p data-testid="picker-loading" style={{ color: '#6c757d' }}>Loading patients…</p>}
            {error !== null && error !== undefined && (
                <div role="alert" data-testid="picker-error" style={{ color: '#842029', background: '#fff5f5', border: '1px solid #f5c2c7', padding: 12, borderRadius: 8 }}>
                    Could not load patients.
                    <button
                        type="button"
                        onClick={() => refetch()}
                        style={{ marginLeft: 12, padding: '4px 10px', borderRadius: 6, border: '1px solid #842029', background: 'transparent', color: '#842029', cursor: 'pointer' }}
                    >
                        Retry
                    </button>
                </div>
            )}
            {!isLoading && !error && rows.length === 0 && (
                <p data-testid="picker-empty" style={{ color: '#6c757d' }}>
                    No patients match.
                </p>
            )}
            {rows.length > 0 && (
                <table style={tableStyle} data-testid="picker-table">
                    <thead>
                        <tr>
                            <th style={headerCellStyle}>Name</th>
                            <th style={headerCellStyle}>DOB</th>
                            <th style={headerCellStyle}>Sex</th>
                            <th style={headerCellStyle}>MRN</th>
                        </tr>
                    </thead>
                    <tbody>
                        {rows.map((p) => {
                            const isActive = activeFhirId !== null && p.id === activeFhirId;
                            return (
                                <tr
                                    key={p.id}
                                    onClick={() => open(p.id)}
                                    style={{
                                        cursor: 'pointer',
                                        background: isActive ? '#fff8e1' : 'transparent',
                                        borderLeft: isActive ? '3px solid #f59f00' : '3px solid transparent',
                                    }}
                                    data-testid="picker-row"
                                    data-patient-id={p.id}
                                    data-active-patient={isActive ? 'true' : 'false'}
                                    onMouseEnter={(e) => {
                                        if (!isActive) e.currentTarget.style.background = '#f8f9fa';
                                    }}
                                    onMouseLeave={(e) => {
                                        e.currentTarget.style.background = isActive ? '#fff8e1' : 'transparent';
                                    }}
                                >
                                    <td style={cellStyle}>
                                        {isActive && (
                                            <span
                                                aria-label="Active patient"
                                                title="Currently open in OpenEMR"
                                                style={{ marginRight: 8, color: '#f59f00', fontSize: 12 }}
                                            >
                                                ●
                                            </span>
                                        )}
                                        {patientName(p)}
                                    </td>
                                    <td style={cellStyle}>{p.birthDate ?? '—'}</td>
                                    <td style={cellStyle}>{p.gender ?? '—'}</td>
                                    <td style={cellStyle}>{patientMrn(p)}</td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            )}
        </section>
    );
}
