/**
 * W2 extraction schemas — strict shapes for the three supported document
 * types (lab_pdf, intake_form, medication_list).
 *
 * Field sets match the W2 spec verbatim; W2_ARCHITECTURE.md links each
 * field to the spec text. The `citation` field on every extracted row
 * carries the source provenance + bbox so the answerer can render the
 * click-to-source modal directly from the row.
 *
 * Schemas are inline JSONSchema objects per the W1 convention
 * (agent/src/tools/internal/validate.ts:19-20). Compiled lazily at module
 * load via Ajv. Tools / routes call `validateLabPdf(...)` etc.
 *
 * @package   AgentForge
 */

import type { JSONSchema } from '../types/tools.ts';
import { compile } from '../tools/internal/validate.ts';

/** doc_type union — the three supported types. */
export type ExtractionDocType = 'lab_pdf' | 'intake_form' | 'medication_list';

export const EXTRACTION_DOC_TYPES: readonly ExtractionDocType[] = [
    'lab_pdf',
    'intake_form',
    'medication_list',
] as const;

/** Citation shape recorded ALONG WITH each extracted row. Matches the
 *  W2 citation contract (spec §5) and the W1 Citation extension (W2 fields
 *  on Citation in src/types/citations.ts). */
const citationSchema: JSONSchema = {
    type: 'object',
    properties: {
        source_type: { type: 'string', enum: ['document'] },
        source_id: { type: 'string', minLength: 1 },
        page_or_section: { type: 'string', minLength: 1 },
        field_or_chunk_id: { type: 'string', minLength: 1 },
        quote_or_value: { type: 'string' },
        bbox: {
            type: 'array',
            items: { type: 'number' },
            minItems: 4,
            maxItems: 4,
        },
    },
    required: ['source_type', 'source_id', 'page_or_section', 'field_or_chunk_id', 'quote_or_value'],
    additionalProperties: false,
};

// =============================================================================
// lab_pdf — spec §2: test name, value, unit, reference range, collection date,
// abnormal flag, source citation. We add `loinc` (W1 already speaks LOINC) and
// `extraction_confidence` (drives the confidence pill in the review UX).
// =============================================================================

const labFieldSchema: JSONSchema = {
    type: 'object',
    properties: {
        test_name: { type: 'string', minLength: 1 },
        value: { type: ['number', 'string'] },
        unit: { type: 'string' },
        reference_range_low: { type: ['number', 'null'] },
        reference_range_high: { type: ['number', 'null'] },
        abnormal_flag: { type: 'string', enum: ['low', 'normal', 'high', 'critical', 'unknown'] },
        collection_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        loinc: { type: 'string' },
        citation: citationSchema,
        extraction_confidence: { type: 'number', minimum: 0, maximum: 1 },
    },
    // W2 spec §2 lists "reference range" as a required lab field — modeled
    // here as the (low, high) tuple. Both keys MUST be present in every
    // emitted field; their VALUE may be `null` when the lab is qualitative
    // (urine appearance, "negative" antibody result) so the VLM doesn't
    // have to fabricate a numeric range. See memory-bank/spec_audit.md
    // Req 2 — Gap #1.
    required: ['test_name', 'value', 'unit', 'reference_range_low', 'reference_range_high', 'abnormal_flag', 'collection_date', 'citation', 'extraction_confidence'],
    additionalProperties: false,
};

export const labPdfSchema: JSONSchema = {
    type: 'object',
    properties: {
        schema_version: { type: 'string', enum: ['lab_pdf.v1'] },
        fields: { type: 'array', items: labFieldSchema },
        // Patient name as printed on the document header. Optional —
        // not all reports carry it. UI compares against the active
        // chart and shows a disclaimer when they don't match, so
        // clinicians don't accidentally accept someone else's labs
        // into the wrong chart.
        patient_name_on_document: { type: 'string' },
        validation_errors: { type: 'array', items: { type: 'string' } },
    },
    required: ['schema_version', 'fields', 'validation_errors'],
    additionalProperties: false,
};

// =============================================================================
// intake_form — spec §2: demographics, chief concern, current medications,
// allergies, family history, source citation.
// =============================================================================

const demographicsSchema: JSONSchema = {
    type: 'object',
    properties: {
        name: { type: 'string' },
        dob: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        sex: { type: 'string', enum: ['male', 'female', 'other', 'unknown'] },
    },
    required: ['name', 'dob', 'sex'],
    additionalProperties: false,
};

const intakeMedicationSchema: JSONSchema = {
    type: 'object',
    properties: {
        name: { type: 'string', minLength: 1 },
        dose: { type: 'string' },
        frequency: { type: 'string' },
    },
    required: ['name'],
    additionalProperties: false,
};

const intakeAllergySchema: JSONSchema = {
    type: 'object',
    properties: {
        substance: { type: 'string', minLength: 1 },
        reaction: { type: 'string' },
        severity: { type: 'string', enum: ['mild', 'moderate', 'severe', 'unknown'] },
    },
    required: ['substance'],
    additionalProperties: false,
};

export const intakeFormSchema: JSONSchema = {
    type: 'object',
    properties: {
        schema_version: { type: 'string', enum: ['intake_form.v1'] },
        demographics: demographicsSchema,
        chief_concern: { type: 'string' },
        current_medications: { type: 'array', items: intakeMedicationSchema },
        allergies: { type: 'array', items: intakeAllergySchema },
        family_history: { type: 'string' },
        citation: citationSchema,
        extraction_confidence: { type: 'number', minimum: 0, maximum: 1 },
        // Optional — same purpose as on labPdfSchema; intake forms
        // also typically print a header name we can cross-check.
        patient_name_on_document: { type: 'string' },
        validation_errors: { type: 'array', items: { type: 'string' } },
    },
    // W2 spec §2 lists "family history" as a required intake field. Modeled
    // as a free-text string; empty string ("") is the explicit "no relatives
    // listed" / "patient declined" signal so the VLM doesn't have to invent
    // history. See memory-bank/spec_audit.md Req 2 — Gap #2.
    required: ['schema_version', 'demographics', 'chief_concern', 'current_medications', 'allergies', 'family_history', 'citation', 'extraction_confidence', 'validation_errors'],
    additionalProperties: false,
};

// =============================================================================
// medication_list — Wave 3 third doc type. Patients bring lists from ER /
// specialist; the agent reconciles. Each medication is a row with its own
// citation so the review screen can highlight per-row bboxes.
// =============================================================================

const medicationRowSchema: JSONSchema = {
    type: 'object',
    properties: {
        name: { type: 'string', minLength: 1 },
        dose: { type: 'string' },
        frequency: { type: 'string' },
        route: { type: 'string' },
        source_provider: { type: 'string' },
        last_filled: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        citation: citationSchema,
        extraction_confidence: { type: 'number', minimum: 0, maximum: 1 },
    },
    required: ['name', 'citation', 'extraction_confidence'],
    additionalProperties: false,
};

export const medicationListSchema: JSONSchema = {
    type: 'object',
    properties: {
        schema_version: { type: 'string', enum: ['medication_list.v1'] },
        medications: { type: 'array', items: medicationRowSchema },
        patient_name_on_document: { type: 'string' },
        validation_errors: { type: 'array', items: { type: 'string' } },
    },
    required: ['schema_version', 'medications', 'validation_errors'],
    additionalProperties: false,
};

// =============================================================================
// Compiled validators — exported for HTTP route + tool handler use.
// =============================================================================

export const validateLabPdf = compile(labPdfSchema);
export const validateIntakeForm = compile(intakeFormSchema);
export const validateMedicationList = compile(medicationListSchema);

export function schemaForDocType(docType: ExtractionDocType): JSONSchema {
    switch (docType) {
        case 'lab_pdf':
            return labPdfSchema;
        case 'intake_form':
            return intakeFormSchema;
        case 'medication_list':
            return medicationListSchema;
    }
}

export function validatorForDocType(docType: ExtractionDocType) {
    switch (docType) {
        case 'lab_pdf':
            return validateLabPdf;
        case 'intake_form':
            return validateIntakeForm;
        case 'medication_list':
            return validateMedicationList;
    }
}
