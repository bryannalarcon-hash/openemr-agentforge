/**
 * EncountersCard — `Encounter?patient=<id>&_sort=-date&_count=10`.
 *
 * Slice 7's "one additional section". Default pick: Encounters —
 * simplest FHIR shape, parity with the existing PHP visit-history.
 *
 * @package   ModernDashboard
 */
'use client';

import { useFhirSearch } from '../../lib/use-fhir-resource';
import { useChildSpan } from '../../lib/SpaTracerContext';
import { codeableLabel, type FhirEncounter } from '../../lib/fhir-types';
import { ClinicalCard, projectBundle } from './ClinicalCard';

export function EncountersCard({ patientId }: { readonly patientId: string }) {
    useChildSpan('card.EncountersCard', { patientId });
    const { data, isLoading, error, refetch } = useFhirSearch<FhirEncounter>(
        'Encounter',
        { patient: patientId, _sort: '-date', _count: '10' },
    );
    const rows = projectBundle<FhirEncounter>(data, 'Encounter');
    return (
        <ClinicalCard
            title="Encounters"
            testId="encounters"
            isLoading={isLoading}
            error={error}
            onRetry={() => refetch()}
            rows={rows}
            renderPreview={(items) => {
                const dates = items.slice(0, 3).map((e) => e.period?.start?.slice(0, 10)).filter((s): s is string => !!s);
                const more = items.length - dates.length;
                return `Most recent: ${dates.join(', ')}${more > 0 ? ` (+${more} more)` : ''}`;
            }}
            renderRow={(e) => {
                const start = e.period?.start;
                const klass = e.class?.display ?? e.class?.code ?? '';
                const reason = (e.reasonCode ?? []).map(codeableLabel).filter((s) => s !== '—').join('; ');
                const status = e.status ?? '';
                const date = start ? start.slice(0, 10) : '—';
                return (
                    <div>
                        <strong>{date}</strong>
                        <span style={{ color: '#6c757d', marginLeft: 8, fontSize: 12 }}>
                            {[klass, status, reason].filter(Boolean).join(' · ')}
                        </span>
                    </div>
                );
            }}
        />
    );
}
