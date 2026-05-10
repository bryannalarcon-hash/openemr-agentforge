/**
 * FHIR Bundle fixtures used by per-card component tests. Each one is
 * a minimal but realistic R4 shape — enough fields to exercise the
 * card's projection logic without dragging in a full server profile.
 *
 * Shape conventions:
 *   - `entry[].resource.resourceType` is always set (cards filter by
 *     it via `projectBundle()`)
 *   - codes use `coding[].display` so the `codeableLabel()` fallback
 *     ladder picks the display string before falling back to code/—
 *
 * @package   ModernDashboard
 */

export const PATIENT_ID = '11111111-2222-3333-4444-555555555555';

export const emptyBundle = {
    resourceType: 'Bundle',
    type: 'searchset',
    total: 0,
    entry: [],
} as const;

export const allergiesBundle = {
    resourceType: 'Bundle',
    type: 'searchset',
    entry: [
        {
            resource: {
                resourceType: 'AllergyIntolerance',
                id: 'a1',
                code: { text: 'Penicillin' },
                criticality: 'high',
                reaction: [{ severity: 'severe' }],
            },
        },
        {
            resource: {
                resourceType: 'AllergyIntolerance',
                id: 'a2',
                code: { coding: [{ display: 'Latex' }] },
                criticality: 'low',
            },
        },
    ],
} as const;

export const problemsBundle = {
    resourceType: 'Bundle',
    type: 'searchset',
    entry: [
        {
            resource: {
                resourceType: 'Condition',
                id: 'c1',
                code: { text: 'Hypertension' },
                clinicalStatus: { coding: [{ code: 'active', display: 'Active' }] },
                onsetDateTime: '2024-03-15',
            },
        },
    ],
} as const;

/**
 * `medsBundle` — historical fixture, kept for any consumers that
 * still reference MedicationStatement. The MedsCard now uses
 * `activeMedsBundle` against MedicationRequest because OpenEMR's
 * FHIR R4 server does not expose MedicationStatement.
 */
export const medsBundle = {
    resourceType: 'Bundle',
    type: 'searchset',
    entry: [
        {
            resource: {
                resourceType: 'MedicationStatement',
                id: 'm1',
                status: 'active',
                medicationCodeableConcept: { text: 'Lisinopril 10mg' },
                dosage: [{ text: '1 tablet daily' }],
            },
        },
    ],
} as const;

export const activeMedsBundle = {
    resourceType: 'Bundle',
    type: 'searchset',
    entry: [
        {
            resource: {
                resourceType: 'MedicationRequest',
                id: 'rx-active-1',
                status: 'active',
                medicationCodeableConcept: { text: 'Lisinopril 10mg' },
                dosageInstruction: [{ text: '1 tablet daily' }],
            },
        },
    ],
} as const;

export const prescriptionsBundle = {
    resourceType: 'Bundle',
    type: 'searchset',
    entry: [
        {
            resource: {
                resourceType: 'MedicationRequest',
                id: 'rx1',
                status: 'active',
                medicationCodeableConcept: { text: 'Atorvastatin 20mg' },
                dosageInstruction: [{ text: '1 tab daily at bedtime' }],
                authoredOn: '2026-01-12',
            },
        },
    ],
} as const;

export const careTeamBundle = {
    resourceType: 'Bundle',
    type: 'searchset',
    entry: [
        {
            resource: {
                resourceType: 'CareTeam',
                id: 'ct1',
                name: 'Primary Care Team',
                status: 'active',
                participant: [
                    {
                        role: [{ coding: [{ display: 'Primary care provider' }] }],
                        member: { display: 'Dr. Jane Smith' },
                    },
                ],
            },
        },
    ],
} as const;

export const encountersBundle = {
    resourceType: 'Bundle',
    type: 'searchset',
    entry: [
        {
            resource: {
                resourceType: 'Encounter',
                id: 'e1',
                status: 'finished',
                class: { code: 'AMB', display: 'ambulatory' },
                period: { start: '2026-04-22T09:00:00Z', end: '2026-04-22T09:30:00Z' },
                reasonCode: [{ text: 'Annual physical' }],
            },
        },
    ],
} as const;

export const patientResource = {
    resourceType: 'Patient',
    id: PATIENT_ID,
    name: [{ family: 'Doe', given: ['Jane'] }],
    birthDate: '1985-06-12',
    gender: 'female',
    active: true,
    identifier: [
        {
            type: { coding: [{ code: 'MR' }] },
            value: 'MRN-9001',
        },
    ],
} as const;
