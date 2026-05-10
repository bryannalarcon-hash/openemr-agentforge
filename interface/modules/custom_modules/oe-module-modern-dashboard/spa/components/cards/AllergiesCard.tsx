/**
 * AllergiesCard — `AllergyIntolerance?patient=<id>`.
 *
 * @package   ModernDashboard
 */
'use client';

import { useFhirSearch } from '../../lib/use-fhir-resource';
import { useChildSpan } from '../../lib/SpaTracerContext';
import { codeableLabel, type FhirAllergyIntolerance } from '../../lib/fhir-types';
import { editLinkForPid } from '../../lib/edit-link';
import { ClinicalCard, projectBundle } from './ClinicalCard';

interface AllergiesCardProps {
    readonly patientId: string;
    readonly openemrPid?: string | null;
}

export function AllergiesCard({ patientId, openemrPid }: AllergiesCardProps) {
    useChildSpan('card.AllergiesCard', { patientId });
    const { data, isLoading, error, refetch } = useFhirSearch<FhirAllergyIntolerance>(
        'AllergyIntolerance',
        { patient: patientId },
    );
    const rows = projectBundle<FhirAllergyIntolerance>(data, 'AllergyIntolerance');
    return (
        <ClinicalCard
            title="Allergies"
            testId="allergies"
            isLoading={isLoading}
            error={error}
            onRetry={() => refetch()}
            rows={rows}
            edit={editLinkForPid('/interface/patient_file/summary/stats_full.php?active=all&category=allergy', openemrPid)}
            renderRow={(a) => {
                const label = codeableLabel(a.code);
                const severity = (a.reaction ?? [])[0]?.severity;
                const criticality = a.criticality;
                return (
                    <div>
                        <strong>{label}</strong>
                        {(severity || criticality) && (
                            <span style={{ color: '#6c757d', marginLeft: 8, fontSize: 12 }}>
                                {[criticality && `criticality: ${criticality}`, severity && `severity: ${severity}`]
                                    .filter(Boolean)
                                    .join(' · ')}
                            </span>
                        )}
                    </div>
                );
            }}
        />
    );
}
