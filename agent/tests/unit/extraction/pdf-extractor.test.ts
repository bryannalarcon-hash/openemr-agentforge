/**
 * Unit tests for buildAnthropicPdfExtractor — focuses on the magic-byte
 * content-type detection that decides whether a request is routed
 * through Anthropic's `document` block (PDF) vs `image` block (raster
 * images), or rejected as unsupported.
 *
 * The Anthropic SDK is stubbed via a minimal AnthropicMessages so the
 * extractor's outbound shape is observable without a network call.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildAnthropicPdfExtractor, buildStubPdfExtractor } from '../../../src/extraction/pdf-extractor.ts';
import type { AnthropicMessages } from '../../../src/observability/index.ts';

interface CapturedRequest {
    body: unknown;
}

function spyAnthropic(): { client: AnthropicMessages; calls: CapturedRequest[] } {
    const calls: CapturedRequest[] = [];
    const client: AnthropicMessages = {
        async create(body: unknown) {
            calls.push({ body });
            // Return a minimal valid extraction response. The schema
            // validator is exercised by other tests; here we just
            // verify the request shape.
            return {
                content: [{
                    type: 'text',
                    text: JSON.stringify({
                        schema_version: 'lab_pdf.v1',
                        fields: [],
                        validation_errors: [],
                    }),
                }],
                usage: { input_tokens: 1, output_tokens: 1 },
            } as unknown as Awaited<ReturnType<AnthropicMessages['create']>>;
        },
    };
    return { client, calls };
}

const MINIMAL_PDF = Buffer.from('%PDF-1.4\n%%EOF\n');
const MINIMAL_PNG = Buffer.from([
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, // signature
    // IHDR chunk so the bytes look plausible — content doesn't matter
    // for the extractor (Anthropic side does decoding).
    0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4,
    0x89, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
]);
const MINIMAL_JPEG = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00]);
const MINIMAL_DOCX = Buffer.from([0x50, 0x4B, 0x03, 0x04, 0x14, 0x00]); // ZIP container marker

test('buildAnthropicPdfExtractor: PDF magic bytes route through document block', async () => {
    const spy = spyAnthropic();
    const extractor = buildAnthropicPdfExtractor({
        anthropic: spy.client, model: 'claude-haiku-4-5-20251001', maxTokens: 256,
    });
    const result = await extractor.extract({
        pdfBytes: new Uint8Array(MINIMAL_PDF),
        documentId: 'd1', docType: 'lab_pdf',
    });
    assert.equal(result.error, undefined);
    assert.equal(spy.calls.length, 1);
    const body = spy.calls[0]?.body as { messages: Array<{ content: Array<{ type: string; source?: { media_type?: string } }> }> };
    const sourceBlock = body.messages[0]?.content[0];
    assert.equal(sourceBlock?.type, 'document');
    assert.equal(sourceBlock?.source?.media_type, 'application/pdf');
});

test('buildAnthropicPdfExtractor: PNG magic bytes route through image/png block', async () => {
    const spy = spyAnthropic();
    const extractor = buildAnthropicPdfExtractor({
        anthropic: spy.client, model: 'claude-haiku-4-5-20251001', maxTokens: 256,
    });
    const result = await extractor.extract({
        pdfBytes: new Uint8Array(MINIMAL_PNG),
        documentId: 'd1', docType: 'lab_pdf',
    });
    assert.equal(result.error, undefined);
    assert.equal(spy.calls.length, 1);
    const body = spy.calls[0]?.body as { messages: Array<{ content: Array<{ type: string; source?: { media_type?: string } }> }> };
    const sourceBlock = body.messages[0]?.content[0];
    assert.equal(sourceBlock?.type, 'image');
    assert.equal(sourceBlock?.source?.media_type, 'image/png');
});

test('buildAnthropicPdfExtractor: JPEG magic bytes route through image/jpeg block', async () => {
    const spy = spyAnthropic();
    const extractor = buildAnthropicPdfExtractor({
        anthropic: spy.client, model: 'claude-haiku-4-5-20251001', maxTokens: 256,
    });
    const result = await extractor.extract({
        pdfBytes: new Uint8Array(MINIMAL_JPEG),
        documentId: 'd1', docType: 'lab_pdf',
    });
    assert.equal(result.error, undefined);
    assert.equal(spy.calls.length, 1);
    const body = spy.calls[0]?.body as { messages: Array<{ content: Array<{ type: string; source?: { media_type?: string } }> }> };
    const sourceBlock = body.messages[0]?.content[0];
    assert.equal(sourceBlock?.type, 'image');
    assert.equal(sourceBlock?.source?.media_type, 'image/jpeg');
});

test('buildAnthropicPdfExtractor: DOCX rejected as unsupported, no Anthropic call', async () => {
    const spy = spyAnthropic();
    const extractor = buildAnthropicPdfExtractor({
        anthropic: spy.client, model: 'claude-haiku-4-5-20251001', maxTokens: 256,
    });
    const result = await extractor.extract({
        pdfBytes: new Uint8Array(MINIMAL_DOCX),
        documentId: 'd1', docType: 'lab_pdf',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    assert.equal(result.error, 'unsupported_content_type');
    assert.equal(result.detectedContentType, 'docx');
    assert.equal(spy.calls.length, 0,
        'Anthropic must not be called when the bytes are unsupported (avoids token spend on a guaranteed failure)');
    assert.ok((result.validationErrors[0] ?? '').includes('PDF'),
        'rejection message should hint at the PDF/image fallback path so the user knows what to do');
});

test('buildAnthropicPdfExtractor: empty bytes + no mime hint rejected gracefully', async () => {
    const spy = spyAnthropic();
    const extractor = buildAnthropicPdfExtractor({
        anthropic: spy.client, model: 'claude-haiku-4-5-20251001', maxTokens: 256,
    });
    const result = await extractor.extract({
        pdfBytes: new Uint8Array([0xDE, 0xAD, 0xBE, 0xEF]),
        documentId: 'd1', docType: 'lab_pdf',
    });
    assert.equal(result.error, 'unsupported_content_type');
    assert.equal(spy.calls.length, 0);
});

// ──────────────────────── stub variant: bbox in canned citations ──────
test('buildStubPdfExtractor: lab_pdf canned data emits bbox on every field citation', async () => {
    const stub = buildStubPdfExtractor();
    const r = await stub.extract({
        pdfBytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]), // %PDF
        documentId: 'doc-stub-1', docType: 'lab_pdf',
    });
    const data = r.data as { fields: Array<{ citation: { bbox?: number[] } }> };
    assert.ok(Array.isArray(data.fields) && data.fields.length >= 3, 'lab_pdf stub must emit ≥ 3 rows');
    for (const f of data.fields) {
        const bbox = f.citation.bbox;
        assert.ok(Array.isArray(bbox) && bbox.length === 4,
            `every stub citation must carry a 4-element bbox so review.js + the doc-preview modal render highlights; got ${JSON.stringify(f.citation)}`);
        const [x0, y0, x1, y1] = bbox as number[];
        assert.ok(x0! >= 0 && x1! <= 612 && y0! >= 0 && y1! <= 792, 'bbox must fit letter-size page');
        assert.ok(x1! > x0! && y1! > y0!, 'bbox must have positive area');
    }
});

test('buildStubPdfExtractor: medication_list canned data emits bbox on every medication citation', async () => {
    const stub = buildStubPdfExtractor();
    const r = await stub.extract({
        pdfBytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
        documentId: 'doc-stub-2', docType: 'medication_list',
    });
    const data = r.data as { medications: Array<{ citation: { bbox?: number[] } }> };
    assert.ok(Array.isArray(data.medications) && data.medications.length >= 2);
    for (const m of data.medications) {
        assert.ok(Array.isArray(m.citation.bbox) && m.citation.bbox.length === 4);
    }
});

test('buildStubPdfExtractor: intake_form canned data emits a bbox on the single citation', async () => {
    const stub = buildStubPdfExtractor();
    const r = await stub.extract({
        pdfBytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
        documentId: 'doc-stub-3', docType: 'intake_form',
    });
    const data = r.data as { citation: { bbox?: number[] } };
    assert.ok(Array.isArray(data.citation.bbox) && data.citation.bbox.length === 4);
});
