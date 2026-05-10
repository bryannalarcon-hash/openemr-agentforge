/**
 * Minimal FHIR R4 resource shapes used by the Modern Dashboard SPA.
 *
 * Each interface is a strict subset of the spec — only the fields that
 * the UI cards actually read. Unknown fields are preserved by the
 * client's pass-through validator (resources keep extra properties).
 *
 * @package   ModernDashboard
 */

export interface FhirCoding {
    readonly system?: string;
    readonly code?: string;
    readonly display?: string;
}

export interface FhirCodeableConcept {
    readonly text?: string;
    readonly coding?: ReadonlyArray<FhirCoding>;
}

export interface FhirReference {
    readonly reference?: string;
    readonly display?: string;
    readonly type?: string;
}

export interface FhirPeriod {
    readonly start?: string;
    readonly end?: string;
}

export interface FhirAnnotation {
    readonly text?: string;
    readonly authorString?: string;
    readonly time?: string;
}

export interface FhirAllergyIntolerance {
    readonly resourceType: 'AllergyIntolerance';
    readonly id: string;
    readonly clinicalStatus?: FhirCodeableConcept;
    readonly verificationStatus?: FhirCodeableConcept;
    readonly category?: ReadonlyArray<string>;
    readonly criticality?: 'low' | 'high' | 'unable-to-assess';
    readonly code?: FhirCodeableConcept;
    readonly recordedDate?: string;
    readonly note?: ReadonlyArray<FhirAnnotation>;
    readonly reaction?: ReadonlyArray<{
        readonly manifestation?: ReadonlyArray<FhirCodeableConcept>;
        readonly severity?: 'mild' | 'moderate' | 'severe';
    }>;
}

export interface FhirCondition {
    readonly resourceType: 'Condition';
    readonly id: string;
    readonly clinicalStatus?: FhirCodeableConcept;
    readonly verificationStatus?: FhirCodeableConcept;
    readonly category?: ReadonlyArray<FhirCodeableConcept>;
    readonly code?: FhirCodeableConcept;
    readonly onsetDateTime?: string;
    readonly recordedDate?: string;
    readonly note?: ReadonlyArray<FhirAnnotation>;
}

export interface FhirMedicationStatement {
    readonly resourceType: 'MedicationStatement';
    readonly id: string;
    readonly status?: string;
    readonly medicationCodeableConcept?: FhirCodeableConcept;
    readonly medicationReference?: FhirReference;
    readonly effectiveDateTime?: string;
    readonly effectivePeriod?: FhirPeriod;
    readonly dateAsserted?: string;
    readonly dosage?: ReadonlyArray<{ readonly text?: string }>;
    readonly note?: ReadonlyArray<FhirAnnotation>;
}

export interface FhirMedicationRequest {
    readonly resourceType: 'MedicationRequest';
    readonly id: string;
    readonly status?: string;
    readonly intent?: string;
    readonly medicationCodeableConcept?: FhirCodeableConcept;
    readonly medicationReference?: FhirReference;
    readonly authoredOn?: string;
    readonly requester?: FhirReference;
    readonly dosageInstruction?: ReadonlyArray<{ readonly text?: string }>;
}

export interface FhirCareTeam {
    readonly resourceType: 'CareTeam';
    readonly id: string;
    readonly status?: string;
    readonly name?: string;
    readonly period?: FhirPeriod;
    readonly participant?: ReadonlyArray<{
        readonly role?: ReadonlyArray<FhirCodeableConcept>;
        readonly member?: FhirReference;
    }>;
}

export interface FhirEncounter {
    readonly resourceType: 'Encounter';
    readonly id: string;
    readonly status?: string;
    readonly class?: FhirCoding;
    readonly type?: ReadonlyArray<FhirCodeableConcept>;
    readonly period?: FhirPeriod;
    readonly reasonCode?: ReadonlyArray<FhirCodeableConcept>;
}

export interface FhirBundleEntry<T> {
    readonly fullUrl?: string;
    readonly resource?: T;
}

export interface FhirBundle<T> {
    readonly resourceType: 'Bundle';
    readonly type?: string;
    readonly total?: number;
    readonly entry?: ReadonlyArray<FhirBundleEntry<T>>;
}

export type FhirResourceType =
    | 'Patient'
    | 'AllergyIntolerance'
    | 'Condition'
    | 'MedicationStatement'
    | 'MedicationRequest'
    | 'CareTeam'
    | 'Encounter'
    | 'Observation';

/** Best-effort label for a CodeableConcept, with sensible fallbacks. */
export function codeableLabel(c: FhirCodeableConcept | undefined): string {
    if (!c) return '—';
    if (c.text && c.text.length > 0) return c.text;
    const coding = c.coding ?? [];
    for (const co of coding) {
        if (co.display && co.display.length > 0) return co.display;
    }
    for (const co of coding) {
        if (co.code) return co.code;
    }
    return '—';
}
