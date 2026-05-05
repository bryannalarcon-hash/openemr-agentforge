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
 * The route mounts whichever one matches the `EXTRACT_PROVIDER` env. We
 * intentionally do NOT route this through the existing `attach_and_extract`
 * tool: that tool was designed for a chat-time three-tier cache lookup
 * (session/db/vlm) and depends on a `PageRenderer` + `VlmClient` pair
 * that were never wired in production. Keeping the upload-time path
 * self-contained shortens the call graph and avoids a dependency cliff.
 *
 * @package   AgentForge
 */

import type { ExtractionDocType } from '../schemas/extraction.ts';
import { validatorForDocType } from '../schemas/extraction.ts';
import type { AnthropicMessages } from '../observability/index.ts';

export interface PdfExtractInput {
    pdfBytes: Uint8Array;
    documentId: string;
    docType: ExtractionDocType;
}

export interface PdfExtractResult {
    /** Schema-validated extraction JSON ready for pending_extraction.extraction_json. */
    data: unknown;
    validationErrors: string[];
    tokensIn: number;
    tokensOut: number;
}

export interface PdfExtractor {
    extract(input: PdfExtractInput): Promise<PdfExtractResult>;
}

// ─── Stub variant: deterministic canned output ───────────────────────────────

/** Per-doc-type canned extraction. The values are realistic enough that
 *  the review-modal UX renders multiple rows and the chat-time LLM has
 *  concrete fields to summarise (e.g., "Hemoglobin 11.2 g/dL low"). */
function cannedFor(docType: ExtractionDocType, documentId: string): unknown {
    const baseCitation = (page: string, chunk: string, quote: string): unknown => ({
        source_type: 'document',
        source_id: documentId,
        page_or_section: page,
        field_or_chunk_id: chunk,
        quote_or_value: quote,
    });
    if (docType === 'lab_pdf') {
        return {
            schema_version: 'lab_pdf.v1',
            fields: [
                {
                    test_name: 'Hemoglobin',
                    value: 11.2,
                    unit: 'g/dL',
                    abnormal_flag: 'low',
                    collection_date: '2026-04-22',
                    citation: baseCitation('p.1', 'cbc_row_1', 'Hemoglobin 11.2 g/dL'),
                    extraction_confidence: 0.94,
                },
                {
                    test_name: 'White Blood Cells',
                    value: 7.8,
                    unit: '10^3/uL',
                    abnormal_flag: 'normal',
                    collection_date: '2026-04-22',
                    citation: baseCitation('p.1', 'cbc_row_2', 'WBC 7.8'),
                    extraction_confidence: 0.92,
                },
                {
                    test_name: 'Platelets',
                    value: 220,
                    unit: '10^3/uL',
                    abnormal_flag: 'normal',
                    collection_date: '2026-04-22',
                    citation: baseCitation('p.1', 'cbc_row_3', 'Platelets 220'),
                    extraction_confidence: 0.90,
                },
            ],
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
            citation: baseCitation('p.1', 'intake_form', 'Sample Patient intake form'),
            extraction_confidence: 0.88,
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
                citation: baseCitation('p.1', 'med_row_1', 'Lisinopril 10mg daily'),
                extraction_confidence: 0.93,
            },
            {
                name: 'Atorvastatin',
                dose: '20mg',
                frequency: 'nightly',
                citation: baseCitation('p.1', 'med_row_2', 'Atorvastatin 20mg nightly'),
                extraction_confidence: 0.91,
            },
        ],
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
        'Extract every lab test result from the attached PDF. Output a JSON object',
        'matching the schema below. Include one entry in `fields[]` per visible row.',
        'Never invent values. Each `citation.bbox` is optional; supply image-coordinate',
        'boxes when you can locate the row, otherwise omit the bbox key entirely.',
    ].join('\n'),
    intake_form: [
        'Extract demographics, chief concern, current medications, allergies, and',
        'family history from the attached intake form PDF. Output a JSON object',
        'matching the schema. Skip what you cannot read.',
    ].join('\n'),
    medication_list: [
        'Extract every medication from the attached PDF. Output one entry in',
        '`medications[]` per drug with name, dose, frequency, route when present.',
    ].join('\n'),
};

function schemaShapeFor(docType: ExtractionDocType): string {
    if (docType === 'lab_pdf') {
        return JSON.stringify({
            schema_version: 'lab_pdf.v1',
            fields: [{
                test_name: 'string',
                value: 'number-or-string',
                unit: 'string',
                abnormal_flag: 'low|normal|high|critical|unknown',
                collection_date: 'YYYY-MM-DD',
                citation: { source_type: 'document', source_id: 'string', page_or_section: 'p.N', field_or_chunk_id: 'string', quote_or_value: 'string' },
                extraction_confidence: 0.0,
            }],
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
            family_history: 'string',
            citation: { source_type: 'document', source_id: 'string', page_or_section: 'p.1', field_or_chunk_id: 'intake', quote_or_value: 'string' },
            extraction_confidence: 0.0,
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
        validation_errors: [],
    });
}

export interface BuildAnthropicPdfExtractorDeps {
    anthropic: AnthropicMessages;
    model: string;
    maxTokens?: number;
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

export function buildAnthropicPdfExtractor(deps: BuildAnthropicPdfExtractorDeps): PdfExtractor {
    const maxTokens = deps.maxTokens ?? 2048;
    return {
        async extract(input) {
            const systemText = [
                PROMPT_BY_DOC_TYPE[input.docType],
                '',
                'You MUST output JSON only — no prose, no markdown fences. The schema is:',
                schemaShapeFor(input.docType),
                '',
                `Use source_id="${input.documentId}" in every citation.`,
            ].join('\n');

            const messageRequest = {
                model: deps.model,
                max_tokens: maxTokens,
                system: systemText,
                messages: [
                    {
                        role: 'user' as const,
                        content: [
                            {
                                type: 'document' as const,
                                source: {
                                    type: 'base64' as const,
                                    media_type: 'application/pdf' as const,
                                    data: base64Encode(input.pdfBytes),
                                },
                            },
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
            const response = await deps.anthropic.create(
                messageRequest as unknown as Parameters<AnthropicMessages['create']>[0],
            );

            const responseAny = response as unknown as {
                content: Array<{ type: string; text?: string }>;
                usage?: { input_tokens?: number; output_tokens?: number };
            };
            const textBlock = responseAny.content.find((b) => b.type === 'text');
            const rawText = stripJsonFence(textBlock?.text ?? '');

            let parsed: unknown;
            try {
                parsed = JSON.parse(rawText);
            } catch {
                return {
                    data: null,
                    validationErrors: ['LLM returned non-JSON content'],
                    tokensIn: responseAny.usage?.input_tokens ?? 0,
                    tokensOut: responseAny.usage?.output_tokens ?? 0,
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
                tokensIn: responseAny.usage?.input_tokens ?? 0,
                tokensOut: responseAny.usage?.output_tokens ?? 0,
            };
        },
    };
}
