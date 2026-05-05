/**
 * Wave 1 Track A: schema validation tests for the three W2 doc types.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    EXTRACTION_DOC_TYPES,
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
