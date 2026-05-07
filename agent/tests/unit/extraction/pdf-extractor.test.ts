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
import type { GenerationArgs, LlmTracer, Span } from '@agent/types';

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

test('buildAnthropicPdfExtractor: stop_reason=max_tokens surfaces a truncation-specific validation error', async () => {
    // Regression for the Kowalski CMP probe (2026-05-07): a full lab
    // panel maxes out the response budget, gets cut off mid-JSON, and
    // JSON.parse fails. Without the truncation detection the user sees
    // a generic "LLM returned non-JSON content" — actionable cause is
    // hidden. The extractor must recognize stop_reason='max_tokens'
    // and surface a message that names the cap so operators know to
    // raise EXTRACT_MAX_TOKENS.
    const truncatingClient: AnthropicMessages = {
        async create() {
            return {
                content: [{ type: 'text', text: '{"schema_version":"lab_pdf.v1","fields":[{"test_name":"Glu' }],
                usage: { input_tokens: 2744, output_tokens: 2048 },
                stop_reason: 'max_tokens',
            } as unknown as Awaited<ReturnType<AnthropicMessages['create']>>;
        },
    };
    const extractor = buildAnthropicPdfExtractor({
        anthropic: truncatingClient, model: 'claude-haiku-4-5-20251001', maxTokens: 2048,
    });
    const result = await extractor.extract({
        pdfBytes: new Uint8Array(MINIMAL_PDF),
        documentId: 'd1', docType: 'lab_pdf',
    });
    assert.equal(result.data, null);
    assert.equal(result.tokensIn, 2744);
    assert.equal(result.tokensOut, 2048);
    const detail = result.validationErrors[0] ?? '';
    assert.match(detail, /truncated/i,
        'truncation detail must say "truncated" so operators see the cause directly');
    assert.match(detail, /max_tokens=2048/,
        'detail must include the configured max_tokens so operators know which knob to turn');
    assert.match(detail, /EXTRACT_MAX_TOKENS/,
        'detail must reference the env var that controls this');
});

test('buildAnthropicPdfExtractor: non-JSON output without max_tokens stop falls back to generic error', async () => {
    // When the model emits prose (no max_tokens cliff), the validation
    // error should still say "LLM returned non-JSON content" — the
    // truncation message would be misleading since the cap wasn't hit.
    const proseClient: AnthropicMessages = {
        async create() {
            return {
                content: [{ type: 'text', text: 'I am sorry, I cannot extract this document.' }],
                usage: { input_tokens: 100, output_tokens: 12 },
                stop_reason: 'end_turn',
            } as unknown as Awaited<ReturnType<AnthropicMessages['create']>>;
        },
    };
    const extractor = buildAnthropicPdfExtractor({
        anthropic: proseClient, model: 'claude-haiku-4-5-20251001', maxTokens: 8192,
    });
    const result = await extractor.extract({
        pdfBytes: new Uint8Array(MINIMAL_PDF),
        documentId: 'd1', docType: 'lab_pdf',
    });
    assert.equal(result.data, null);
    assert.equal(result.validationErrors[0], 'LLM returned non-JSON content',
        'non-truncation parse failures should keep the generic message — truncation is the special case');
});

// =============================================================================
// Langfuse generation observability — user reported they wanted to "see the
// function calling the VLM within the langfuse extraction instead of just the
// /extract call." Today the route emits a span for the HTTP handler but the
// inner Anthropic.create call has no observation, so the trace shows the
// route shell with no LLM-call detail (model, tokens, stop_reason) under it.
// The fix wires a leaf generation observation around each Anthropic call,
// matching the pattern loop-runner / briefing already use.
// =============================================================================

interface RecordedGeneration {
    args: GenerationArgs;
}

function fakeTracer(): { tracer: LlmTracer; generations: RecordedGeneration[] } {
    const generations: RecordedGeneration[] = [];
    const noopSpan: Span = {
        setAttribute() { /* noop */ },
        setStatus() { /* noop */ },
        end() { /* noop */ },
        startChild() { return noopSpan; },
    };
    const tracer: LlmTracer = {
        startSpan() { return noopSpan; },
        async trace<T>(_name: string, fn: (span: Span) => Promise<T>): Promise<T> {
            return fn(noopSpan);
        },
        async span<T>(_name: string, fn: (span: Span) => Promise<T>): Promise<T> {
            return fn(noopSpan);
        },
        recordGeneration(args: GenerationArgs): void {
            generations.push({ args });
        },
        async generationFrame<T>(_args: GenerationArgs, fn: () => Promise<T>): Promise<T> {
            return fn();
        },
    };
    return { tracer, generations };
}

test('buildAnthropicPdfExtractor: emits a Langfuse generation per VLM call', async () => {
    const spy = spyAnthropic();
    const { tracer, generations } = fakeTracer();
    const extractor = buildAnthropicPdfExtractor({
        anthropic: spy.client,
        model: 'claude-haiku-4-5-20251001',
        maxTokens: 256,
        tracer,
    });
    await extractor.extract({
        pdfBytes: new Uint8Array(MINIMAL_PDF),
        documentId: 'd1', docType: 'lab_pdf',
    });
    assert.equal(generations.length, 1,
        'each Anthropic.create call must emit exactly one generation observation');
    const g = generations[0]!.args;
    assert.equal(g.name, 'extract.vlm-call',
        'generation name must clearly identify the extract-time VLM call (distinguishes from chat-time llm-call)');
    assert.equal(g.model, 'claude-haiku-4-5-20251001',
        'generation must record the model so cost rollups attribute correctly');
    assert.equal(g.inputTokens, 1, 'generation must record input_tokens from Anthropic usage');
    assert.equal(g.outputTokens, 1, 'generation must record output_tokens from Anthropic usage');
    // Input / output summary shape (PHI-safe — drops raw text, keeps counts).
    const input = g.input as { systemChars?: number; messageCount?: number };
    const output = g.output as { blockCount?: number; blockTypes?: string[]; stopReason?: string | null };
    assert.equal(typeof input.systemChars, 'number',
        'input summary must include systemChars (per summarizeForGeneration)');
    assert.equal(input.messageCount, 1, 'input summary must report messageCount');
    assert.equal(output.blockCount, 1, 'output summary must report block count');
    assert.deepEqual(output.blockTypes, ['text'], 'output summary must list block types');
    assert.ok(g.startTime instanceof Date,
        'generation must carry startTime so Langfuse renders accurate per-call latency');
});

test('buildAnthropicPdfExtractor: emits a generation even when the response fails to parse', async () => {
    // The user is paying for tokens whether or not the JSON parses;
    // hiding a failed call from the Langfuse trace would mask the
    // cost AND the failure shape. The generation must still record.
    const truncatingClient: AnthropicMessages = {
        async create() {
            return {
                content: [{ type: 'text', text: '{"schema_version":"lab_pdf.v1","fields":[{"test' }],
                usage: { input_tokens: 2744, output_tokens: 2048 },
                stop_reason: 'max_tokens',
            } as unknown as Awaited<ReturnType<AnthropicMessages['create']>>;
        },
    };
    const { tracer, generations } = fakeTracer();
    const extractor = buildAnthropicPdfExtractor({
        anthropic: truncatingClient,
        model: 'claude-haiku-4-5-20251001',
        maxTokens: 2048,
        tracer,
    });
    const result = await extractor.extract({
        pdfBytes: new Uint8Array(MINIMAL_PDF),
        documentId: 'd1', docType: 'lab_pdf',
    });
    assert.equal(result.data, null, 'sanity: parse failure');
    assert.equal(generations.length, 1,
        'failed parse must STILL emit a generation — the API call happened and was billed');
    assert.equal(generations[0]!.args.inputTokens, 2744);
    assert.equal(generations[0]!.args.outputTokens, 2048);
    const output = generations[0]!.args.output as { stopReason?: string | null };
    assert.equal(output.stopReason, 'max_tokens',
        'output.stopReason must surface so operators see the truncation cause in the trace');
});

test('buildAnthropicPdfExtractor: tracer is OPTIONAL — backward compatible without one', async () => {
    // Existing call sites that don't pass a tracer must keep working.
    // No generation is recorded; the call still succeeds.
    const spy = spyAnthropic();
    const extractor = buildAnthropicPdfExtractor({
        anthropic: spy.client,
        model: 'claude-haiku-4-5-20251001',
        maxTokens: 256,
        // No tracer.
    });
    const result = await extractor.extract({
        pdfBytes: new Uint8Array(MINIMAL_PDF),
        documentId: 'd1', docType: 'lab_pdf',
    });
    assert.equal(result.error, undefined,
        'tracer-less extraction must succeed (backward-compat for existing wiring)');
});
