/**
 * PrescriptionsCard — `MedicationRequest?patient=<id>`.
 *
 * @package   ModernDashboard
 */
'use client';

import { useFhirSearch } from '../../lib/use-fhir-resource';
import { useChildSpan } from '../../lib/SpaTracerContext';
import { codeableLabel, type FhirMedicationRequest } from '../../lib/fhir-types';
import { editLinkForPid } from '../../lib/edit-link';
import { ClinicalCard, projectBundle } from './ClinicalCard';

interface PrescriptionsCardProps {
    readonly patientId: string;
    readonly openemrPid?: string | null;
}

export function PrescriptionsCard({ patientId, openemrPid }: PrescriptionsCardProps) {
    useChildSpan('card.PrescriptionsCard', { patientId });
    const { data, isLoading, error, refetch } = useFhirSearch<FhirMedicationRequest>(
        'MedicationRequest',
        { patient: patientId },
    );
    const rows = projectBundle<FhirMedicationRequest>(data, 'MedicationRequest');
    // Prescriptions edit URL uses the prescription controller (`id=<pid>`,
    // not `pid=<pid>` — quirk of OpenEMR's older controllers).
    const editHref = openemrPid !== undefined && openemrPid !== null && openemrPid !== ''
        ? `/controller.php?prescription&list&id=${encodeURIComponent(openemrPid)}`
        : null;
    return (
        <ClinicalCard
            title="Prescriptions"
            testId="prescriptions"
            isLoading={isLoading}
            error={error}
            onRetry={() => refetch()}
            rows={rows}
            edit={editHref ? { href: editHref } : undefined}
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
