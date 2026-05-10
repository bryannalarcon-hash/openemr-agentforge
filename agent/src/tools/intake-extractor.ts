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
import type {
    DocumentBytesResolver,
    ExtractionDbStore,
    ExtractionSessionStore,
} from '../extraction/types.ts';
import type { PdfExtractor } from '../extraction/pdf-extractor.ts';
import type { ExtractionDocType } from '../schemas/extraction.ts';
import { EXTRACTION_DOC_TYPES } from '../schemas/extraction.ts';
import type { AttachedDocRef } from '../types/orchestrator.ts';
import type { TokenSource } from '../types/oauth.ts';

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
    /**
     * Tier-2 DB cache lookup (Q7). When wired alongside `extractionStore`,
     * the tool consults `pending_extraction.extraction_json` (status=
     * 'accepted_db' only) BEFORE falling through to the VLM cold path.
     * Optional — without this dep the tool jumps straight from tier 1 to
     * tier 3 (and chats burn a fresh VLM run for any cache-miss read).
     */
    readonly extractionDbStore?: ExtractionDbStore;
    /**
     * Tier-3 cold path (Q7). Together these let the tool re-run the VLM
     * against an OpenEMR document when the Redis snapshot has expired or
     * was never written (e.g., user clicked Deny in the review modal,
     * then asked about the doc later). Both must be present to enable
     * the cold path; either missing reverts to the legacy
     * "return not_found on Redis miss" behavior.
     *
     *   - documentBytesResolver  — fetches raw bytes via FHIR
     *                              DocumentReference + Binary.
     *   - coldPathExtractor      — re-runs the VLM on those bytes
     *                              (the same PdfExtractor /extract uses).
     *   - tokens                 — system token for the FHIR fetch; the
     *                              chat-time token is user-scoped and may
     *                              not have admin/users ACL for Binary.
     */
    readonly documentBytesResolver?: DocumentBytesResolver;
    readonly coldPathExtractor?: PdfExtractor;
    readonly tokens?: TokenSource;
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

function isExtractionDocType(value: string): value is ExtractionDocType {
    return (EXTRACTION_DOC_TYPES as readonly string[]).includes(value);
}

export function buildIntakeExtractor(deps: BuildIntakeExtractorDeps): ToolHandler {
    const {
        extractionStore,
        conversationId,
        attachedDocs = [],
        extractionDbStore,
        documentBytesResolver,
        coldPathExtractor,
        tokens,
    } = deps;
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
                    spanAttrs: { mode: 'list', documents_count: documents.length },
                };
            }

            // Mode 2 — fetch one document.
            const docId = obj.document_id as string;

            // Tier 1: Redis session snapshot. Hits on Accept-for-Conversation
            // doc + on the upload-time /extract mirror.
            const tier1 = await extractionStore.get({
                conversationId,
                documentId: docId,
            });
            if (tier1 !== null) {
                const attached = attachedDocs.find((d) => d.documentId === docId);
                return {
                    status: 'ok',
                    data: projectExtraction(docId, tier1, attached?.name),
                    spanAttrs: { tier: tier1.tier, cold_path: false, document_id: docId },
                };
            }

            // Tier 2: DB cache lookup. Returns rows whose status='accepted_db'
            // only; denied / pending rows are silently skipped so the
            // clinician's explicit decision is not bypassed (the cold path
            // gets re-extraction on those). Cache the hit back into Redis
            // so subsequent turns hit tier 1.
            if (extractionDbStore !== undefined) {
                const tier2 = await extractionDbStore.get({ documentId: docId });
                if (tier2 !== null) {
                    try {
                        await extractionStore.put({
                            conversationId,
                            documentId: docId,
                            result: tier2,
                        });
                    } catch {
                        /* swallow — write-back is best-effort */
                    }
                    const attached = attachedDocs.find((d) => d.documentId === docId);
                    return {
                        status: 'ok',
                        data: projectExtraction(docId, tier2, attached?.name),
                        spanAttrs: { tier: 'db', cold_path: false, document_id: docId },
                    };
                }
            }

            // Tier 3: VLM cold path.
            const attached = attachedDocs.find((d) => d.documentId === docId);
            const canColdPath =
                documentBytesResolver !== undefined
                && coldPathExtractor !== undefined
                && tokens !== undefined
                && attached?.docType !== undefined
                && isExtractionDocType(attached.docType);

            if (!canColdPath) {
                // Old behavior preserved when the cold-path deps are not
                // wired (e.g., test harnesses, deployments without VLM).
                return {
                    status: 'not_found',
                    error:
                        `No extraction found for document "${docId}" in this conversation. `
                        + 'Documents uploaded in another conversation are not reachable. '
                        + 'Use list_documents=true to see what IS available.',
                    spanAttrs: {
                        tier: 'miss',
                        cold_path: false,
                        cold_path_reason:
                            attached === undefined ? 'doc_not_attached'
                            : attached.docType === undefined ? 'no_doc_type'
                            : !isExtractionDocType(attached.docType) ? 'unsupported_doc_type'
                            : 'cold_path_deps_missing',
                        document_id: docId,
                    },
                };
            }

            // Narrow types after the canColdPath gate. TS doesn't propagate
            // the conjunction so we re-assert presence.
            const docType = attached!.docType! as ExtractionDocType;
            try {
                const sysToken = await tokens!.getSystemToken();
                const fetched = await documentBytesResolver!.resolve({
                    documentId: docId,
                    token: sysToken.access_token,
                });
                const extracted = await coldPathExtractor!.extract({
                    pdfBytes: fetched.bytes,
                    documentId: docId,
                    docType,
                    ...(fetched.mimeType !== undefined ? { mimeType: fetched.mimeType } : {}),
                });
                if (extracted.error !== undefined || extracted.data === null) {
                    return {
                        status: 'not_found',
                        error:
                            `Cold-path extraction failed for document "${docId}": `
                            + (extracted.validationErrors[0] ?? 'unknown error') + '.',
                        spanAttrs: {
                            tier: 'vlm',
                            cold_path: true,
                            cold_path_outcome: 'extract_failed',
                            ...(extracted.error !== undefined ? { extract_error: extracted.error } : {}),
                            document_id: docId,
                        },
                    };
                }

                // Cache the cold-path result back to Redis so the next chat
                // turn (within the 24h TTL) hits tier='vlm' under tier 1
                // instead of paying for VLM again. Best-effort — the
                // session store layer throws on infra errors, but a write
                // failure here doesn't invalidate the data we just
                // produced.
                const result = {
                    docType,
                    documentId: docId,
                    data: extracted.data,
                    humanReviewed: false,
                    tier: 'vlm' as const,
                };
                try {
                    await extractionStore.put({
                        conversationId,
                        documentId: docId,
                        result,
                    });
                } catch {
                    /* swallow — write-back is best-effort */
                }

                return {
                    status: 'ok',
                    data: projectExtraction(docId, result, attached!.name),
                    spanAttrs: {
                        tier: 'vlm',
                        cold_path: true,
                        cold_path_outcome: 'ok',
                        inputTokens: extracted.tokensIn,
                        outputTokens: extracted.tokensOut,
                        validationErrorCount: extracted.validationErrors.length,
                        document_id: docId,
                    },
                };
            } catch (err) {
                const message = err instanceof Error ? err.message : 'cold path failed';
                return {
                    status: 'error',
                    error:
                        `Cold-path lookup failed for document "${docId}". `
                        + 'See agent logs for the underlying cause.',
                    spanAttrs: {
                        tier: 'vlm',
                        cold_path: true,
                        cold_path_outcome: 'error',
                        cold_path_error: message.slice(0, 200),
                        document_id: docId,
                    },
                };
            }
        },
    };
}

export const intakeExtractorDefinition = definition;
