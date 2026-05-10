/**
 * Upload-time PDF extractor.
 *
 * Used by `POST /extract` when the OpenEMR PHP `upload.php` posts a fresh
 * document and asks the agent to populate the per-doc-type extraction
 * JSON. Two implementations:
 *
 *   - `buildAnthropicPdfExtractor(...)` — sends the PDF directly to Claude
 *     as a `document` block (Anthropic's native PDF support; no local
 *     rendering needed). Production path.
 *
 *   - `buildStubPdfExtractor()` — returns deterministic canned multi-row
 *     output regardless of input. Used when `EXTRACT_PROVIDER=stub` so
 *     smoke tests can verify the upload→review→accept→chat wiring without
 *     burning real LLM cost or depending on PDF text the model can read.
 *
 * The route mounts whichever one matches the `EXTRACT_PROVIDER` env.
 * The upload-time path is intentionally self-contained — it is the
 * production extraction surface (called by upload.php → POST /extract)
 * and does not depend on any agent-side tool registry.
 *
 * @package   AgentForge
 */

import type { ExtractionDocType } from '../schemas/extraction.ts';
import { validatorForDocType } from '../schemas/extraction.ts';
import type { AnthropicMessages } from '../observability/index.ts';
import { summarizeForGeneration } from '../observability/llm-middleware.ts';
import type { LlmTracer } from '@agent/types';

export interface PdfExtractInput {
    /** Raw bytes — PDF, PNG, JPEG, GIF, or WebP. The extractor sniffs
     *  the magic bytes (and falls back to mimeType when supplied) and
     *  routes to the appropriate Anthropic content block. */
    pdfBytes: Uint8Array;
    documentId: string;
    docType: ExtractionDocType;
    /** Optional MIME hint from the PHP upload pipeline. Used when magic-
     *  byte sniffing is inconclusive (e.g., raw text). Never trusted on
     *  its own — bytes win over hint. */
    mimeType?: string;
}

export interface PdfExtractResult {
    /** Schema-validated extraction JSON ready for pending_extraction.extraction_json. */
    data: unknown;
    validationErrors: string[];
    tokensIn: number;
    tokensOut: number;
    /** Set when the bytes don't match a supported content type so the
     *  caller (route, upload.php) can surface a friendly error to the UI
     *  instead of pretending extraction succeeded. */
    error?: 'unsupported_content_type';
    /** Echoed when error is set — what the extractor saw. */
    detectedContentType?: string;
}

export interface PdfExtractor {
    extract(input: PdfExtractInput): Promise<PdfExtractResult>;
}

// ─── Stub variant: deterministic canned output ───────────────────────────────

/** Per-doc-type canned extraction. The values are realistic enough that
 *  the review-modal UX renders multiple rows and the chat-time LLM has
 *  concrete fields to summarise (e.g., "Hemoglobin 11.2 g/dL low"). */
function cannedFor(docType: ExtractionDocType, documentId: string): unknown {
    // bbox values are realistic letter-size PDF coordinates (612×792 pt
    // page) so review.js's percentage-of-page math renders sensibly-
    // sized rectangles. Each row gets a horizontal stripe at a different
    // Y so the audit-modal smoke can verify the overlay layer paints
    // multiple non-overlapping rectangles intersecting the embed.
    const baseCitation = (
        page: string,
        chunk: string,
        quote: string,
        bbox: [number, number, number, number],
    ): unknown => ({
        source_type: 'document',
        source_id: documentId,
        page_or_section: page,
        field_or_chunk_id: chunk,
        quote_or_value: quote,
        bbox,
    });
    if (docType === 'lab_pdf') {
        return {
            schema_version: 'lab_pdf.v1',
            fields: [
                {
                    test_name: 'Hemoglobin',
                    value: 11.2,
                    unit: 'g/dL',
                    reference_range_low: 12.0,
                    reference_range_high: 15.5,
                    abnormal_flag: 'low',
                    collection_date: '2026-04-22',
                    loinc: '718-7',
                    citation: baseCitation('p.1', 'cbc_row_1', 'Hemoglobin 11.2 g/dL', [60, 220, 540, 252]),
                    extraction_confidence: 0.94,
                },
                {
                    test_name: 'White Blood Cells',
                    value: 7.8,
                    unit: '10^3/uL',
                    reference_range_low: 4.0,
                    reference_range_high: 11.0,
                    abnormal_flag: 'normal',
                    collection_date: '2026-04-22',
                    loinc: '6690-2',
                    citation: baseCitation('p.1', 'cbc_row_2', 'WBC 7.8', [60, 290, 540, 322]),
                    extraction_confidence: 0.92,
                },
                {
                    test_name: 'Platelets',
                    value: 220,
                    unit: '10^3/uL',
                    reference_range_low: 150,
                    reference_range_high: 400,
                    abnormal_flag: 'normal',
                    collection_date: '2026-04-22',
                    loinc: '777-3',
                    citation: baseCitation('p.1', 'cbc_row_3', 'Platelets 220', [60, 360, 540, 392]),
                    extraction_confidence: 0.90,
                },
            ],
            patient_name_on_document: 'Sample Patient',
            validation_errors: [],
        };
    }
    if (docType === 'intake_form') {
        return {
            schema_version: 'intake_form.v1',
            demographics: { name: 'Sample Patient', dob: '1985-03-14', sex: 'female' },
            chief_concern: 'fatigue and headaches for 2 weeks',
            current_medications: [{ name: 'Metformin', dose: '500mg', frequency: 'BID' }],
            allergies: [{ substance: 'Penicillin', severity: 'moderate' }],
            family_history: 'Mother: type 2 diabetes',
            citation: baseCitation('p.1', 'intake_form', 'Sample Patient intake form', [40, 60, 572, 240]),
            extraction_confidence: 0.88,
            patient_name_on_document: 'Sample Patient',
            validation_errors: [],
        };
    }
    return {
        schema_version: 'medication_list.v1',
        medications: [
            {
                name: 'Lisinopril',
                dose: '10mg',
                frequency: 'daily',
                citation: baseCitation('p.1', 'med_row_1', 'Lisinopril 10mg daily', [40, 200, 380, 232]),
                extraction_confidence: 0.93,
            },
            {
                name: 'Atorvastatin',
                dose: '20mg',
                frequency: 'nightly',
                citation: baseCitation('p.1', 'med_row_2', 'Atorvastatin 20mg nightly', [40, 260, 380, 292]),
                extraction_confidence: 0.91,
            },
        ],
        patient_name_on_document: 'Sample Patient',
        validation_errors: [],
    };
}

export function buildStubPdfExtractor(): PdfExtractor {
    return {
        async extract(input) {
            const data = cannedFor(input.docType, input.documentId);
            return { data, validationErrors: [], tokensIn: 0, tokensOut: 0 };
        },
    };
}

// ─── Real variant: Anthropic PDF document content ────────────────────────────

const PROMPT_BY_DOC_TYPE: Record<ExtractionDocType, string> = {
    lab_pdf: [
        'Extract every lab test result from the attached document. Output a JSON',
        'object matching the schema below. Include one entry in `fields[]` per',
        'visible row. Never invent values. Each `citation.bbox` is optional;',
        'supply image-coordinate boxes when you can locate the row, otherwise',
        'omit the bbox key entirely.',
        '',
        'Required reference-range keys (W2 spec §2): every field MUST include',
        '`reference_range_low` AND `reference_range_high`. If the row prints a',
        'numeric range like "70 - 99", emit those numbers. If the test is',
        'qualitative (urine appearance, "negative" antibody result) or the',
        'document does not print a range, emit `null` for both keys — DO NOT',
        'omit the keys and DO NOT fabricate a number.',
    ].join('\n'),
    intake_form: [
        'Extract demographics, chief concern, current medications, allergies, and',
        'family history from the attached intake form document. Output a JSON',
        'object matching the schema. Skip what you cannot read.',
        '',
        'Required `family_history` key (W2 spec §2): always include the key.',
        'If the form contains family-history text, copy it verbatim. If the',
        'patient left the section blank, declined to answer, or the form does',
        'not have a family-history section, emit `""` (empty string) — DO NOT',
        'omit the key and DO NOT fabricate relatives.',
    ].join('\n'),
    medication_list: [
        'Extract every medication from the attached document. Output one entry',
        'in `medications[]` per drug with name, dose, frequency, route when',
        'present.',
    ].join('\n'),
};

function schemaShapeFor(docType: ExtractionDocType): string {
    // patient_name_on_document is included in every shape so the model
    // emits the header name when present. The review UI compares it
    // against the active chart and shows a disclaimer on mismatch.
    if (docType === 'lab_pdf') {
        return JSON.stringify({
            schema_version: 'lab_pdf.v1',
            fields: [{
                test_name: 'string',
                value: 'number-or-string',
                unit: 'string',
                reference_range_low: 'number | null (REQUIRED — null when the document does not print a numeric range)',
                reference_range_high: 'number | null (REQUIRED — null when the document does not print a numeric range)',
                abnormal_flag: 'low|normal|high|critical|unknown',
                collection_date: 'YYYY-MM-DD',
                citation: { source_type: 'document', source_id: 'string', page_or_section: 'p.N', field_or_chunk_id: 'string', quote_or_value: 'string' },
                extraction_confidence: 0.0,
            }],
            patient_name_on_document: 'string (verbatim header text — omit when not visible)',
            validation_errors: [],
        });
    }
    if (docType === 'intake_form') {
        return JSON.stringify({
            schema_version: 'intake_form.v1',
            demographics: { name: 'string', dob: 'YYYY-MM-DD', sex: 'male|female|other|unknown' },
            chief_concern: 'string',
            current_medications: [{ name: 'string', dose: 'string', frequency: 'string' }],
            allergies: [{ substance: 'string', severity: 'mild|moderate|severe|unknown' }],
            family_history: 'string (REQUIRED — emit "" if the form has no family-history section, was left blank, or the patient declined)',
            citation: { source_type: 'document', source_id: 'string', page_or_section: 'p.1', field_or_chunk_id: 'intake', quote_or_value: 'string' },
            extraction_confidence: 0.0,
            patient_name_on_document: 'string (header name; same value as demographics.name when present)',
            validation_errors: [],
        });
    }
    return JSON.stringify({
        schema_version: 'medication_list.v1',
        medications: [{
            name: 'string', dose: 'string', frequency: 'string',
            citation: { source_type: 'document', source_id: 'string', page_or_section: 'p.N', field_or_chunk_id: 'string', quote_or_value: 'string' },
            extraction_confidence: 0.0,
        }],
        patient_name_on_document: 'string (header name — omit if not visible)',
        validation_errors: [],
    });
}

export interface BuildAnthropicPdfExtractorDeps {
    anthropic: AnthropicMessages;
    model: string;
    maxTokens?: number;
    /**
     * Optional Langfuse tracer. When supplied, each Anthropic.create call
     * surfaces as a leaf `extract.vlm-call` generation observation in the
     * trace tree (model, input/output summary, tokens in/out, stop_reason,
     * startTime). Without this, the route span shows the HTTP shell with
     * no LLM-call detail underneath. Optional so existing wiring without
     * a tracer (test harnesses, CLI utilities) still works.
     */
    tracer?: LlmTracer;
}

/** Encode bytes to base64 without copying through a Node Buffer hot path. */
function base64Encode(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('base64');
}

/** Strip ```json fences if the model wraps its output. */
function stripJsonFence(text: string): string {
    const trimmed = text.trim();
    const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
    if (fenceMatch) return fenceMatch[1] ?? trimmed;
    return trimmed;
}

/** Anthropic's accepted content-block payload kinds for our extraction
 *  pipeline. PDFs go in `document` blocks; raster images (PNG/JPEG/GIF/
 *  WebP) go in `image` blocks. Anything else (DOCX, TIFF, BMP, etc.) is
 *  rejected — Anthropic doesn't accept those directly and a conversion
 *  step is out of scope for this layer. */
type DetectedKind =
    | { kind: 'pdf' }
    | { kind: 'image'; mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' }
    | { kind: 'unsupported'; detected: string };

/** Sniff the leading bytes to identify the file type. The mimeType hint
 *  is only consulted when the bytes are inconclusive (e.g., the user
 *  uploaded a `.docx` that lacks a recognizable header). */
function detectKind(bytes: Uint8Array, mimeHint?: string): DetectedKind {
    // PDF: %PDF-
    if (bytes.length >= 5
        && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2D) {
        return { kind: 'pdf' };
    }
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (bytes.length >= 8
        && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47
        && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A) {
        return { kind: 'image', mediaType: 'image/png' };
    }
    // JPEG: FF D8 FF
    if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
        return { kind: 'image', mediaType: 'image/jpeg' };
    }
    // GIF: "GIF87a" or "GIF89a"
    if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46
        && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
        return { kind: 'image', mediaType: 'image/gif' };
    }
    // WebP: "RIFF....WEBP"
    if (bytes.length >= 12
        && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
        && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
        return { kind: 'image', mediaType: 'image/webp' };
    }
    // Fall back to the mime hint for types whose magic bytes vary or
    // that we deliberately want to reject with a specific name.
    const hint = (mimeHint ?? '').toLowerCase();
    if (hint.startsWith('image/')) {
        // Hint says image but bytes don't match a supported subtype.
        return { kind: 'unsupported', detected: hint };
    }
    if (hint === 'application/msword'
        || hint === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
        return { kind: 'unsupported', detected: 'docx' };
    }
    if (hint.startsWith('text/')) {
        return { kind: 'unsupported', detected: 'text' };
    }
    return { kind: 'unsupported', detected: hint || 'unknown' };
}

export function buildAnthropicPdfExtractor(deps: BuildAnthropicPdfExtractorDeps): PdfExtractor {
    const maxTokens = deps.maxTokens ?? 2048;
    return {
        async extract(input) {
            const detected = detectKind(input.pdfBytes, input.mimeType);
            if (detected.kind === 'unsupported') {
                return {
                    data: null,
                    validationErrors: [
                        `Unsupported content type "${detected.detected}". The extractor accepts PDFs and raster images (PNG, JPEG, GIF, WebP). For Word/Excel files, please export to PDF before uploading.`,
                    ],
                    tokensIn: 0,
                    tokensOut: 0,
                    error: 'unsupported_content_type',
                    detectedContentType: detected.detected,
                };
            }

            const systemText = [
                PROMPT_BY_DOC_TYPE[input.docType],
                '',
                'You MUST output JSON only — no prose, no markdown fences. The schema is:',
                schemaShapeFor(input.docType),
                '',
                `Use source_id="${input.documentId}" in every citation.`,
            ].join('\n');

            const dataB64 = base64Encode(input.pdfBytes);
            const sourceBlock = detected.kind === 'pdf'
                ? {
                    type: 'document' as const,
                    source: {
                        type: 'base64' as const,
                        media_type: 'application/pdf' as const,
                        data: dataB64,
                    },
                }
                : {
                    type: 'image' as const,
                    source: {
                        type: 'base64' as const,
                        media_type: detected.mediaType,
                        data: dataB64,
                    },
                };
            const messageRequest = {
                model: deps.model,
                max_tokens: maxTokens,
                system: systemText,
                messages: [
                    {
                        role: 'user' as const,
                        content: [
                            sourceBlock,
                            {
                                type: 'text' as const,
                                text: 'Extract the document into the schema described in the system prompt.',
                            },
                        ],
                    },
                ],
            };

            // The agent's AnthropicMessages structural type accepts the SDK's
            // create() shape. PDF document blocks are typed in @anthropic-ai/sdk
            // but the project-local type is intentionally narrow; cast here.
            const startTime = new Date();
            const response = await deps.anthropic.create(
                messageRequest as unknown as Parameters<AnthropicMessages['create']>[0],
            );

            const responseAny = response as unknown as {
                content: Array<{ type: string; text?: string }>;
                usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
                stop_reason?: string;
            };

            // Surface the VLM call as a leaf Langfuse generation. Done HERE
            // (not in a generationFrame) because the extractor has no
            // subsequent work that should nest under it — the schema
            // validator + parsing are local CPU work, not a billable LLM
            // step. Recording always — including on parse failure — so the
            // trace + cost rollup don't hide truncated / non-JSON cases.
            // Pattern matches loop-runner / briefing's existing usage of
            // summarizeForGeneration + recordGeneration.
            if (deps.tracer) {
                const summary = summarizeForGeneration(
                    messageRequest as unknown as Parameters<typeof summarizeForGeneration>[0],
                    response as unknown as Parameters<typeof summarizeForGeneration>[1],
                );
                deps.tracer.recordGeneration({
                    name: 'extract.vlm-call',
                    model: deps.model,
                    input: summary.input,
                    output: summary.output,
                    inputTokens: responseAny.usage?.input_tokens ?? 0,
                    outputTokens: responseAny.usage?.output_tokens ?? 0,
                    ...(responseAny.usage?.cache_read_input_tokens !== undefined
                        ? { cacheReadTokens: responseAny.usage.cache_read_input_tokens }
                        : {}),
                    ...(responseAny.usage?.cache_creation_input_tokens !== undefined
                        ? { cacheWriteTokens: responseAny.usage.cache_creation_input_tokens }
                        : {}),
                    startTime,
                });
            }

            const textBlock = responseAny.content.find((b) => b.type === 'text');
            const rawText = stripJsonFence(textBlock?.text ?? '');
            const tokensIn  = responseAny.usage?.input_tokens  ?? 0;
            const tokensOut = responseAny.usage?.output_tokens ?? 0;
            const truncated = responseAny.stop_reason === 'max_tokens';

            let parsed: unknown;
            try {
                parsed = JSON.parse(rawText);
            } catch {
                // The most common cause of unparseable output is
                // stop_reason='max_tokens' — the model was cut off mid-JSON.
                // Distinguish the two so callers (upload.php, smokes) get
                // an actionable error instead of a generic
                // "LLM returned non-JSON content".
                const reason = truncated
                    ? `LLM output truncated at max_tokens=${maxTokens} (raise EXTRACT_MAX_TOKENS for larger documents). `
                      + `tokens_out=${tokensOut}.`
                    : 'LLM returned non-JSON content';
                return {
                    data: null,
                    validationErrors: [reason],
                    tokensIn,
                    tokensOut,
                };
            }

            const validate = validatorForDocType(input.docType);
            const valid = validate(parsed);
            const errors: string[] = [];
            if (!valid) {
                for (const e of validate.errors ?? []) {
                    errors.push(`${e.instancePath || '/'} ${e.message ?? 'invalid'}`);
                }
            }
            return {
                data: parsed,
                validationErrors: errors,
                tokensIn,
                tokensOut,
            };
        },
    };
}
