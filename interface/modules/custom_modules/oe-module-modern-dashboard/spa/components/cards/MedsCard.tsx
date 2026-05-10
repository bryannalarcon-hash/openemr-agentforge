/**
 * MedsCard — `MedicationStatement?patient=<id>`.
 *
 * @package   ModernDashboard
 */
'use client';

import { useFhirSearch } from '../../lib/use-fhir-resource';
import { codeableLabel, type FhirMedicationStatement } from '../../lib/fhir-types';
import { ClinicalCard, projectBundle } from './ClinicalCard';

export function MedsCard({ patientId }: { readonly patientId: string }) {
    const { data, isLoading, error, refetch } = useFhirSearch<FhirMedicationStatement>(
        'MedicationStatement',
        { patient: patientId },
    );
    const rows = projectBundle<FhirMedicationStatement>(data, 'MedicationStatement');
    return (
        <ClinicalCard
            title="Medications"
            testId="meds"
            isLoading={isLoading}
            error={error}
            onRetry={() => refetch()}
            rows={rows}
            renderRow={(m) => {
                const label = codeableLabel(m.medicationCodeableConcept) !== '—'
                    ? codeableLabel(m.medicationCodeableConcept)
                    : (m.medicationReference?.display ?? '—');
                const dosage = (m.dosage ?? [])[0]?.text;
                const status = m.status ?? '';
                return (
                    <div>
                        <strong>{label}</strong>
                        <span style={{ color: '#6c757d', marginLeft: 8, fontSize: 12 }}>
                            {[status, dosage].filter(Boolean).join(' · ')}
                        </span>
                    </div>
                );
            }}
        />
    );
}
