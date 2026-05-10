/**
 * MedsCard — current medications.
 *
 * OpenEMR's FHIR R4 server does not expose `MedicationStatement` (404
 * on the capability statement), so we project active prescriptions
 * via `MedicationRequest?patient=<id>&status=active` to render the
 * "current medications" list. PrescriptionsCard, in turn, renders the
 * full prescription history (active + completed + on-hold).
 *
 * The PRD called out MedicationStatement; we deviate from the spec
 * here because the upstream simply does not expose it. The
 * MedicationRequest projection covers the same clinical surface
 * (what is the patient currently on) for the demo.
 *
 * @package   ModernDashboard
 */
'use client';

import { useFhirSearch } from '../../lib/use-fhir-resource';
import { useChildSpan } from '../../lib/SpaTracerContext';
import { codeableLabel, type FhirMedicationRequest } from '../../lib/fhir-types';
import { ClinicalCard, projectBundle } from './ClinicalCard';

export function MedsCard({ patientId }: { readonly patientId: string }) {
    useChildSpan('card.MedsCard', { patientId });
    const { data, isLoading, error, refetch } = useFhirSearch<FhirMedicationRequest>(
        'MedicationRequest',
        { patient: patientId, status: 'active' },
    );
    const rows = projectBundle<FhirMedicationRequest>(data, 'MedicationRequest');
    return (
        <ClinicalCard
            title="Medications"
            testId="meds"
            isLoading={isLoading}
            error={error}
            onRetry={() => refetch()}
            rows={rows}
            emptyMessage="No active medications on record."
            renderPreview={(items) => {
                const labels = items.slice(0, 3).map((rx) => {
                    const lbl = codeableLabel(rx.medicationCodeableConcept);
                    return lbl !== '—' ? lbl : (rx.medicationReference?.display ?? '—');
                }).filter((s) => s !== '—');
                const more = items.length - labels.length;
                return labels.join(', ') + (more > 0 ? ` (+${more} more)` : '');
            }}
            renderRow={(rx) => {
                const label = codeableLabel(rx.medicationCodeableConcept) !== '—'
                    ? codeableLabel(rx.medicationCodeableConcept)
                    : (rx.medicationReference?.display ?? '—');
                const dosage = (rx.dosageInstruction ?? [])[0]?.text;
                return (
                    <div>
                        <strong>{label}</strong>
                        {dosage && (
                            <span style={{ color: '#6c757d', marginLeft: 8, fontSize: 12 }}>
                                {dosage}
                            </span>
                        )}
                    </div>
                );
            }}
        />
    );
}
