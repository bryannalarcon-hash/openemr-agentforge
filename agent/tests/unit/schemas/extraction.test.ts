/**
 * Wave 1 Track A: schema validation tests for the three W2 doc types.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    EXTRACTION_DOC_TYPES,
    intakeFormSchema,
    labPdfSchema,
    schemaForDocType,
    validateIntakeForm,
    validateLabPdf,
    validateMedicationList,
    validatorForDocType,
} from '../../../src/schemas/extraction.ts';

test('EXTRACTION_DOC_TYPES: exactly the three spec doc types', () => {
    assert.deepEqual([...EXTRACTION_DOC_TYPES], ['lab_pdf', 'intake_form', 'medication_list']);
});

test('lab_pdf schema: minimal valid extraction', () => {
    const ok = validateLabPdf({
        schema_version: 'lab_pdf.v1',
        fields: [
            {
                test_name: 'Hemoglobin A1c',
                value: 7.4,
                unit: '%',
                reference_range_low: 4.0,
                reference_range_high: 5.6,
                abnormal_flag: 'high',
                collection_date: '2026-04-22',
                loinc: '4548-4',
                citation: {
                    source_type: 'document',
                    source_id: 'DocumentReference/abc-123',
                    page_or_section: 'p.2',
                    field_or_chunk_id: 'lab_row_3',
                    quote_or_value: 'HbA1c  7.4 %  (4.0-5.6)',
                    bbox: [142, 380, 612, 412],
                },
                extraction_confidence: 0.91,
            },
        ],
        validation_errors: [],
    });
    assert.equal(ok, true, JSON.stringify(validateLabPdf.errors));
});

test('lab_pdf schema: rejects missing required field', () => {
    const ok = validateLabPdf({
        schema_version: 'lab_pdf.v1',
        fields: [{ test_name: 'A1c', value: 7.4 }], // missing unit + abnormal_flag + collection_date + citation + extraction_confidence
        validation_errors: [],
    });
    assert.equal(ok, false);
});

test('lab_pdf schema: rejects non-iso collection_date', () => {
    const ok = validateLabPdf({
        schema_version: 'lab_pdf.v1',
        fields: [
            {
                test_name: 'A1c',
                value: 7.4,
                unit: '%',
                // Range present so the only reason for rejection is the
                // bad date format below — keeps the test focused on the
                // collection_date pattern, post Spec-Req-2 tightening.
                reference_range_low: 4.0,
                reference_range_high: 5.6,
                abnormal_flag: 'high',
                collection_date: '04/22/2026', // wrong format
                citation: {
                    source_type: 'document',
                    source_id: 'doc',
                    page_or_section: 'p.1',
                    field_or_chunk_id: 'r1',
                    quote_or_value: '7.4',
                },
                extraction_confidence: 0.91,
            },
        ],
        validation_errors: [],
    });
    assert.equal(ok, false);
});

test('intake_form schema: minimal valid extraction', () => {
    const ok = validateIntakeForm({
        schema_version: 'intake_form.v1',
        demographics: { name: 'Jane Doe', dob: '1980-05-12', sex: 'female' },
        chief_concern: 'fatigue',
        current_medications: [{ name: 'metformin' }],
        allergies: [{ substance: 'penicillin' }],
        family_history: 'father T2DM',
        citation: {
            source_type: 'document',
            source_id: 'DocumentReference/intake-1',
            page_or_section: 'whole-form',
            field_or_chunk_id: 'intake-1',
            quote_or_value: '(form-level citation)',
        },
        extraction_confidence: 0.85,
        validation_errors: [],
    });
    assert.equal(ok, true, JSON.stringify(validateIntakeForm.errors));
});

test('medication_list schema: minimal valid extraction', () => {
    const ok = validateMedicationList({
        schema_version: 'medication_list.v1',
        medications: [
            {
                name: 'lisinopril',
                dose: '10 mg',
                frequency: 'daily',
                citation: {
                    source_type: 'document',
                    source_id: 'DocumentReference/med-1',
                    page_or_section: 'p.1',
                    field_or_chunk_id: 'med_row_1',
                    quote_or_value: 'lisinopril 10 mg daily',
                },
                extraction_confidence: 0.88,
            },
        ],
        validation_errors: [],
    });
    assert.equal(ok, true, JSON.stringify(validateMedicationList.errors));
});

test('schemaForDocType + validatorForDocType: dispatch correctly', () => {
    for (const dt of EXTRACTION_DOC_TYPES) {
        const sch = schemaForDocType(dt);
        assert.equal(sch.type, 'object');
        const validator = validatorForDocType(dt);
        // Empty object should not validate against any of the schemas.
        assert.equal(validator({}), false);
    }
});

// =============================================================================
// Spec Req 2 — required-field shape audit (memory-bank/spec_audit.md).
//
// W2 spec lists `reference range` (lab) and `family history` (intake) among
// the required fields. We model those as nullable (`null` for qualitative
// labs without a numeric range) and empty-string ("" for intake forms that
// genuinely don't list relatives) — but the field NAMES must be present in
// every emitted extraction. These tests assert the schema enforces presence,
// not value. They were authored to fail BEFORE the schema fix; once the
// fix lands they pin the contract so a future cleanup can't regress.
// =============================================================================

test('lab_pdf schema (Spec Req 2 — Gap #1): required[] includes reference_range_low and reference_range_high', () => {
    const fieldsItems = (labPdfSchema as unknown as { properties: { fields: { items: { required: readonly string[] } } } })
        .properties.fields.items;
    assert.ok(Array.isArray(fieldsItems.required),
        'lab_pdf fields.items.required must be an array');
    assert.ok(fieldsItems.required.includes('reference_range_low'),
        'spec lists "reference range" as required → reference_range_low must be in required[]');
    assert.ok(fieldsItems.required.includes('reference_range_high'),
        'spec lists "reference range" as required → reference_range_high must be in required[]');
});

test('lab_pdf schema (Spec Req 2 — Gap #1): rejects a field missing reference_range_low', () => {
    const ok = validateLabPdf({
        schema_version: 'lab_pdf.v1',
        fields: [
            {
                test_name: 'A1c',
                value: 7.4,
                unit: '%',
                // reference_range_low intentionally omitted
                reference_range_high: 5.6,
                abnormal_flag: 'high',
                collection_date: '2026-04-22',
                citation: {
                    source_type: 'document', source_id: 'd1',
                    page_or_section: 'p.1', field_or_chunk_id: 'r1',
                    quote_or_value: '7.4',
                },
                extraction_confidence: 0.91,
            },
        ],
        validation_errors: [],
    });
    assert.equal(ok, false,
        'a lab field with reference_range_high but no reference_range_low must NOT validate');
});

test('lab_pdf schema (Spec Req 2 — Gap #1): null is the explicit "no range" value, not omission', () => {
    // Qualitative tests (urine appearance, "negative" antibody result) don't
    // carry a numeric range. The spec says reference range is required —
    // we satisfy that with explicit `null`, which is correct under the
    // existing `type: ['number', 'null']` declaration. The VLM emits null;
    // it does NOT omit the key.
    const ok = validateLabPdf({
        schema_version: 'lab_pdf.v1',
        fields: [
            {
                test_name: 'Urine appearance',
                value: 'clear',
                unit: '',
                reference_range_low: null,
                reference_range_high: null,
                abnormal_flag: 'normal',
                collection_date: '2026-04-22',
                citation: {
                    source_type: 'document', source_id: 'd1',
                    page_or_section: 'p.1', field_or_chunk_id: 'r1',
                    quote_or_value: 'clear',
                },
                extraction_confidence: 0.95,
            },
        ],
        validation_errors: [],
    });
    assert.equal(ok, true,
        `null ranges must validate (qualitative labs path). errors=${JSON.stringify(validateLabPdf.errors)}`);
});

test('intake_form schema (Spec Req 2 — Gap #2): required[] includes family_history', () => {
    const required = (intakeFormSchema as unknown as { required: readonly string[] }).required;
    assert.ok(Array.isArray(required), 'intake_form schema.required must be an array');
    assert.ok(required.includes('family_history'),
        'spec lists "family history" as required → family_history must be in required[]');
});

test('intake_form schema (Spec Req 2 — Gap #2): rejects payload missing family_history', () => {
    const ok = validateIntakeForm({
        schema_version: 'intake_form.v1',
        demographics: { name: 'Jane Doe', dob: '1980-05-12', sex: 'female' },
        chief_concern: 'fatigue',
        current_medications: [],
        allergies: [],
        // family_history intentionally omitted
        citation: {
            source_type: 'document', source_id: 'd1',
            page_or_section: 'p.1', field_or_chunk_id: 'intake',
            quote_or_value: 'intake form',
        },
        extraction_confidence: 0.85,
        validation_errors: [],
    });
    assert.equal(ok, false,
        'intake_form without family_history must NOT validate');
});

test('intake_form schema (Spec Req 2 — Gap #2): empty string is the explicit "no family history" value', () => {
    // When the patient leaves the family-history section blank or
    // explicitly writes "none", the VLM emits "" — it does NOT omit
    // the key. This keeps the field-presence guarantee without forcing
    // the model to fabricate.
    const ok = validateIntakeForm({
        schema_version: 'intake_form.v1',
        demographics: { name: 'Jane Doe', dob: '1980-05-12', sex: 'female' },
        chief_concern: 'fatigue',
        current_medications: [],
        allergies: [],
        family_history: '',
        citation: {
            source_type: 'document', source_id: 'd1',
            page_or_section: 'p.1', field_or_chunk_id: 'intake',
            quote_or_value: 'intake form',
        },
        extraction_confidence: 0.85,
        validation_errors: [],
    });
    assert.equal(ok, true,
        `empty-string family_history must validate. errors=${JSON.stringify(validateIntakeForm.errors)}`);
});
