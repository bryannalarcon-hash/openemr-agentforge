/**
 * Wave 1 Track A: VLM extraction-runner tests with stub VlmClient.
 *
 * Inner test — no real Anthropic call. Asserts:
 *   - schema-valid VLM output is returned with empty validation_errors[]
 *   - schema-invalid VLM output is returned (drop-on-invalid policy at the
 *     persistence layer, not here) but validation_errors[] is populated
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { runExtraction, systemPromptFor } from '../../../src/extraction/vlm.ts';
import type { VlmClient } from '../../../src/extraction/types.ts';

function stubVlm(rawJson: unknown, tokens: { in: number; out: number } = { in: 100, out: 50 }): VlmClient {
    return {
        async extract() {
            return { rawJson, tokensIn: tokens.in, tokensOut: tokens.out };
        },
    };
}

const validLabPdf = {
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
            citation: {
                source_type: 'document',
                source_id: 'DocumentReference/abc',
                page_or_section: 'p.2',
                field_or_chunk_id: 'lab_row_3',
                quote_or_value: 'HbA1c  7.4 %',
            },
            extraction_confidence: 0.91,
        },
    ],
    validation_errors: [],
};

test('runExtraction: schema-valid VLM output -> empty validation_errors', async () => {
    const result = await runExtraction(stubVlm(validLabPdf), {
        docType: 'lab_pdf',
        documentId: 'doc-1',
        pageImages: [new Uint8Array([0x89, 0x50])],
    });
    assert.deepEqual(result.validationErrors, []);
    assert.equal(result.tokensIn, 100);
    assert.equal(result.tokensOut, 50);
    assert.deepEqual(result.data, validLabPdf);
});

test('runExtraction: schema-invalid VLM output -> validation_errors populated', async () => {
    const bad = { schema_version: 'lab_pdf.v1', fields: [{ test_name: 'A1c' }], validation_errors: [] };
    const result = await runExtraction(stubVlm(bad), {
        docType: 'lab_pdf',
        documentId: 'doc-1',
        pageImages: [new Uint8Array([0x00])],
    });
    assert.ok(result.validationErrors.length > 0, 'expected at least one validation error');
});

test('systemPromptFor: returns a non-empty doc-type-specific prompt', () => {
    for (const dt of ['lab_pdf', 'intake_form', 'medication_list'] as const) {
        const p = systemPromptFor(dt);
        assert.ok(p.length > 20, `prompt for ${dt} should be substantive`);
    }
});
