/**
 * ProblemsCard — `Condition?patient=<id>&category=problem-list-item`.
 *
 * @package   ModernDashboard
 */
'use client';

import { useFhirSearch } from '../../lib/use-fhir-resource';
import { useChildSpan } from '../../lib/SpaTracerContext';
import { codeableLabel, type FhirCondition } from '../../lib/fhir-types';
import { editLinkForPid } from '../../lib/edit-link';
import { ClinicalCard, projectBundle } from './ClinicalCard';

interface ProblemsCardProps {
    readonly patientId: string;
    readonly openemrPid?: string | null;
}

export function ProblemsCard({ patientId, openemrPid }: ProblemsCardProps) {
    useChildSpan('card.ProblemsCard', { patientId });
    const { data, isLoading, error, refetch } = useFhirSearch<FhirCondition>(
        'Condition',
        { patient: patientId, category: 'problem-list-item' },
    );
    const rows = projectBundle<FhirCondition>(data, 'Condition');
    return (
        <ClinicalCard
            title="Problems"
            testId="problems"
            isLoading={isLoading}
            error={error}
            onRetry={() => refetch()}
            rows={rows}
            edit={editLinkForPid('/interface/patient_file/summary/stats_full.php?active=all&category=medical_problem', openemrPid)}
            renderRow={(c) => {
                const label = codeableLabel(c.code);
                const status = codeableLabel(c.clinicalStatus);
                const onset = c.onsetDateTime ?? c.recordedDate;
                return (
                    <div>
                        <strong>{label}</strong>
                        <span style={{ color: '#6c757d', marginLeft: 8, fontSize: 12 }}>
                            {[status !== '—' && status, onset].filter(Boolean).join(' · ')}
                        </span>
                    </div>
                );
            }}
        />
    );
}
