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

import { buildAnthropicPdfExtractor } from '../../../src/extraction/pdf-extractor.ts';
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
