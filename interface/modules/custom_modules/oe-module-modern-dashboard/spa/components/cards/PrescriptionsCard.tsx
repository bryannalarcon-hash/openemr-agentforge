/**
 * PrescriptionsCard — `MedicationRequest?patient=<id>`.
 *
 * @package   ModernDashboard
 */
'use client';

import { useFhirSearch } from '../../lib/use-fhir-resource';
import { useChildSpan } from '../../lib/SpaTracerContext';
import { codeableLabel, type FhirMedicationRequest } from '../../lib/fhir-types';
import { ClinicalCard, projectBundle } from './ClinicalCard';

export function PrescriptionsCard({ patientId }: { readonly patientId: string }) {
    useChildSpan('card.PrescriptionsCard', { patientId });
    const { data, isLoading, error, refetch } = useFhirSearch<FhirMedicationRequest>(
        'MedicationRequest',
        { patient: patientId },
    );
    const rows = projectBundle<FhirMedicationRequest>(data, 'MedicationRequest');
    return (
        <ClinicalCard
            title="Prescriptions"
            testId="prescriptions"
            isLoading={isLoading}
            error={error}
            onRetry={() => refetch()}
            rows={rows}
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
                const status = rx.status ?? '';
                const authored = rx.authoredOn;
                return (
                    <div>
                        <strong>{label}</strong>
                        <span style={{ color: '#6c757d', marginLeft: 8, fontSize: 12 }}>
                            {[status, dosage, authored].filter(Boolean).join(' · ')}
                        </span>
                    </div>
                );
            }}
        />
    );
}
