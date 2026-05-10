/**
 * CareTeamCard — `CareTeam?patient=<id>`.
 *
 * @package   ModernDashboard
 */
'use client';

import { useFhirSearch } from '../../lib/use-fhir-resource';
import { useChildSpan } from '../../lib/SpaTracerContext';
import { codeableLabel, type FhirCareTeam } from '../../lib/fhir-types';
import { ClinicalCard, projectBundle } from './ClinicalCard';

export function CareTeamCard({ patientId }: { readonly patientId: string }) {
    useChildSpan('card.CareTeamCard', { patientId });
    const { data, isLoading, error, refetch } = useFhirSearch<FhirCareTeam>(
        'CareTeam',
        { patient: patientId },
    );
    const rows = projectBundle<FhirCareTeam>(data, 'CareTeam');
    return (
        <ClinicalCard
            title="Care Team"
            testId="careteam"
            isLoading={isLoading}
            error={error}
            onRetry={() => refetch()}
            rows={rows}
            emptyMessage="No care-team members on record."
            renderPreview={(items) => {
                const names = items.slice(0, 3).map((t) => t.name ?? '(unnamed)');
                const more = items.length - names.length;
                return names.join(', ') + (more > 0 ? ` (+${more} more)` : '');
            }}
            renderRow={(team) => {
                const name = team.name ?? '(unnamed care team)';
                const status = team.status ?? '';
                const participants = (team.participant ?? []).map((p) => {
                    const role = (p.role ?? []).map(codeableLabel).filter((s) => s !== '—').join(', ');
                    const member = p.member?.display ?? p.member?.reference ?? '—';
                    return role ? `${member} (${role})` : member;
                });
                return (
                    <div>
                        <strong>{name}</strong>
                        <span style={{ color: '#6c757d', marginLeft: 8, fontSize: 12 }}>{status}</span>
                        {participants.length > 0 && (
                            <ul style={{ margin: '4px 0 0 16px', padding: 0, color: '#495057', fontSize: 13 }}>
                                {participants.map((p, i) => (
                                    <li key={i}>{p}</li>
                                ))}
                            </ul>
                        )}
                    </div>
                );
            }}
        />
    );
}
