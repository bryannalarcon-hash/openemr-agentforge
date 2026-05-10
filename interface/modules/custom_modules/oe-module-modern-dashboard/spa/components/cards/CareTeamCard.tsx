/**
 * CareTeamCard — `CareTeam?patient=<id>`.
 *
 * @package   ModernDashboard
 */
'use client';

import { useFhirSearch } from '../../lib/use-fhir-resource';
import { useChildSpan } from '../../lib/SpaTracerContext';
import { codeableLabel, type FhirCareTeam } from '../../lib/fhir-types';
import { editLinkForPid } from '../../lib/edit-link';
import { ClinicalCard, projectBundle } from './ClinicalCard';

interface CareTeamCardProps {
    readonly patientId: string;
    readonly openemrPid?: string | null;
}

export function CareTeamCard({ patientId, openemrPid }: CareTeamCardProps) {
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
            // OpenEMR's CareTeam is the patient's primary provider —
            // edited via the demographics page's provider field.
            edit={editLinkForPid('/interface/patient_file/summary/demographics.php', openemrPid)}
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
