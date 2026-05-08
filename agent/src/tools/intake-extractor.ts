/**
 * intake_extractor — supervisor tool that lets the chat-time LLM read
 * already-extracted document content. Mirrors retrieve_evidence's shape:
 * input/output JSON-shaped, parameter-free side effects, traced via the
 * usual `tool.<name>` span.
 *
 * Today this is wired against the conversation-scoped session store
 * (`ExtractionSessionStore`), which is populated when:
 *   - a user clicks "Accept (for conversation)" in the review modal, OR
 *   - the /extract route mirrors a successful upload into Redis even when
 *     the user hasn't accepted it yet (see http/routes/extract.ts ~L304).
 *
 * Chart-scope (documents persisted to the patient's chart but uploaded in
 * a different/expired conversation) is a deferred follow-up — those rows
 * already get materialized into FHIR Observations / patient_data so the
 * existing get_* tools surface them; the only thing missing is the raw
 * extraction JSON with bbox/quote info, which would require a separate
 * lookup against OpenEMR's `pending_extraction` table (or a chart-side
 * KV mirror). Until that lands the tool returns
 * `status:'not_found'` with a helpful error.
 *
 * @package   AgentForge
 */

import type {
    JSONSchema,
    ToolContext,
    ToolDefinition,
    ToolHandler,
    ToolResult,
} from '../types/tools.ts';
import type { LlmTracer } from '../types/observability.ts';
import type { ExtractionSessionStore } from '../extraction/types.ts';
import type { AttachedDocRef } from '../types/orchestrator.ts';

import { compile, invalidInput } from './internal/validate.ts';

const inputSchema: JSONSchema = {
    type: 'object',
    properties: {
        document_id: {
            type: 'string',
            minLength: 1,
            description:
                'The id of the document to read. Use list_documents=true first '
                + 'if you do not know the id.',
        },
        list_documents: {
            type: 'boolean',
            description:
                'When true, return the catalog of documents accepted into this '
                + 'conversation (id, filename, doc_type) instead of fetching one. '
                + 'Either list_documents=true OR document_id is required.',
        },
    },
    additionalProperties: false,
};

const validate = compile(inputSchema);

const definition: ToolDefinition = {
    name: 'intake_extractor',
    description: [
        'Read the extracted contents of a document the clinician uploaded into',
        'this chat. The document was OCR/VLM-extracted at upload time and the',
        'result was schema-validated (lab_pdf | intake_form | medication_list).',
        'Returns the extracted fields with bounding boxes + verbatim quotes when',
        'present. Use this when the user asks about something on a specific',
        'document ("what was my hemoglobin?"), or when you need a structured',
        'cite-able quote that the get_* chart tools cannot produce.',
        'Pass list_documents=true (no document_id) to enumerate available',
        'documents first. Pass document_id="..." to fetch one. Documents that',
        'were uploaded but never associated with this conversation are not',
        'reachable yet — only those accepted/staged in this chat are.',
    ].join(' '),
    input_schema: inputSchema,
};

/**
 * Build an intake_extractor tool bound to a single conversation. The
 * conversation id and attached-doc catalog are captured in the closure
 * — the tool's input schema only carries the document id (and an optional
 * list mode), so the LLM cannot read documents from another conversation.
 */
export interface BuildIntakeExtractorDeps {
    readonly extractionStore: ExtractionSessionStore;
    /** Conversation this handler is bound to. */
    readonly conversationId: string;
    /** Documents accepted (or attached) in this conversation. Used to
     *  answer list_documents=true and to surface a friendly filename in
     *  the per-document fetch response. */
    readonly attachedDocs?: ReadonlyArray<AttachedDocRef>;
    /** Optional tracer — when set, each call records `tool.intake_extractor`
     *  attributes (mode, hit/miss) so a grader can see in Langfuse what the
     *  supervisor actually pulled. */
    readonly tracer?: LlmTracer;
}

interface IntakeInput {
    readonly document_id?: string;
    readonly list_documents?: boolean;
}

/** Reduce the raw ExtractionResult to a smaller LLM-facing shape. We keep
 *  fields[] and validation_errors[] (the bits the LLM actually needs to
 *  cite from) and the canonical metadata that lets a downstream citation
 *  carry source_type='document' + page_or_section + quote_or_value. */
function projectExtraction(
    documentId: string,
    extraction: { docType: string; data: unknown; humanReviewed: boolean; tier: string },
    attachedName: string | undefined,
): Record<string, unknown> {
    const result: Record<string, unknown> = {
        document_id: documentId,
        doc_type: extraction.docType,
        human_reviewed: extraction.humanReviewed,
        tier: extraction.tier,
    };
    if (attachedName !== undefined && attachedName.length > 0) {
        result['filename'] = attachedName;
    }
    // The session-store payload is the schema-validated extraction JSON
    // (lab_pdf / intake_form / medication_list). We forward it under
    // `extraction` rather than spreading so the LLM's response can refer
    // to it as a structured sub-object — and so the field shape stays
    // forward-compatible if a future doc_type adds a top-level key.
    result['extraction'] = extraction.data;
    return result;
}

export function buildIntakeExtractor(deps: BuildIntakeExtractorDeps): ToolHandler {
    const { extractionStore, conversationId, attachedDocs = [] } = deps;
    return {
        definition,
        async execute(input: unknown, _ctx: ToolContext): Promise<ToolResult> {
            void _ctx;
            if (!validate(input)) {
                return invalidInput(validate.errors?.[0]?.message ?? 'invalid input');
            }
            const obj = input as IntakeInput;
            if (obj.list_documents !== true && (obj.document_id === undefined || obj.document_id.length === 0)) {
                return invalidInput('expected list_documents=true OR document_id="<id>"');
            }

            // Mode 1 — list documents in this conversation. Pure metadata
            // lookup; we do not hit the session store because the
            // attached-doc catalog already names every reachable doc.
            if (obj.list_documents === true) {
                const documents = attachedDocs.map((d) => ({
                    document_id: d.documentId,
                    ...(d.name !== undefined ? { filename: d.name } : {}),
                    ...(d.docType !== undefined ? { doc_type: d.docType } : {}),
                }));
                return {
                    status: 'ok',
                    data: { documents, count: documents.length },
                };
            }

            // Mode 2 — fetch one document.
            const docId = obj.document_id as string;
            const extraction = await extractionStore.get({
                conversationId,
                documentId: docId,
            });
            if (extraction === null) {
                // Distinguish "not in this conversation" (the typical
                // case) from "store error" — the session-store layer
                // returns null on miss and throws on infra error, so
                // null here is always a clean miss.
                return {
                    status: 'not_found',
                    error:
                        `No extraction found for document "${docId}" in this conversation. `
                        + 'Documents uploaded in another conversation are not reachable. '
                        + 'Use list_documents=true to see what IS available.',
                };
            }

            const attached = attachedDocs.find((d) => d.documentId === docId);
            const data = projectExtraction(docId, extraction, attached?.name);
            return { status: 'ok', data };
        },
    };
}

export const intakeExtractorDefinition = definition;
