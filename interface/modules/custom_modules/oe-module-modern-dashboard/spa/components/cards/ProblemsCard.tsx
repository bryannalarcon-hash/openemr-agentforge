/**
 * ProblemsCard — `Condition?patient=<id>&category=problem-list-item`.
 *
 * @package   ModernDashboard
 */
'use client';

import { useFhirSearch } from '../../lib/use-fhir-resource';
import { useChildSpan } from '../../lib/SpaTracerContext';
import { codeableLabel, type FhirCondition } from '../../lib/fhir-types';
import { ClinicalCard, projectBundle } from './ClinicalCard';

export function ProblemsCard({ patientId }: { readonly patientId: string }) {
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
            renderPreview={(items) => {
                const labels = items.slice(0, 3).map((c) => codeableLabel(c.code)).filter((s) => s !== '—');
                const more = items.length - labels.length;
                return labels.join(', ') + (more > 0 ? ` (+${more} more)` : '');
            }}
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
