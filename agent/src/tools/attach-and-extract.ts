/**
 * attach_and_extract — spec-verbatim W2 document-extraction tool.
 *
 * Signature (W2 spec §1):
 *   attach_and_extract(patient_id, file_path, doc_type)
 *
 * Internally maps `file_path → DocumentReference id` via DocumentResolver,
 * then runs the three-tier cache lookup (session → DB → VLM cold path).
 * Each tier emits an `attach_and_extract.tier` span attribute so the
 * supervisor's routing decision is fully inspectable in Langfuse.
 *
 * The handler is dependency-injected — the orchestrator (Wave 2) builds
 * it with real VlmClient, DocumentResolver, ExtractionSessionStore, and
 * a `dbExtractionLookup` for the DB tier.
 *
 * @package   AgentForge
 */

import type { JSONSchema, ToolContext, ToolDefinition, ToolHandler, ToolResult } from '../types/tools.ts';
import type {
    DocumentResolver,
    ExtractionResult,
    ExtractionSessionStore,
    ExtractionTier,
    VlmClient,
} from '../extraction/types.ts';
import { compile, invalidInput } from './internal/validate.ts';
import { EXTRACTION_DOC_TYPES, type ExtractionDocType, validatorForDocType } from '../schemas/extraction.ts';
import { runExtraction } from '../extraction/vlm.ts';

const inputSchema: JSONSchema = {
    type: 'object',
    properties: {
        patient_id: { type: 'string', minLength: 1 },
        file_path: { type: 'string', minLength: 1 },
        doc_type: { type: 'string', enum: [...EXTRACTION_DOC_TYPES] },
    },
    required: ['patient_id', 'file_path', 'doc_type'],
    additionalProperties: false,
};

const validate = compile(inputSchema);

const definition: ToolDefinition = {
    name: 'attach_and_extract',
    description: [
        'Extract structured fields from a clinical document (lab PDF, intake form,',
        'or medication list) and return them with bbox citations. The document MUST',
        'have already been persisted by the upload pipeline (file_path comes from there).',
        'Returns previously-reviewed extractions when available; only invokes the VLM',
        'on a cache miss.',
    ].join(' '),
    input_schema: inputSchema,
};

/** Lookup a DB-persisted extraction (Accept-to-DB rows) by document_id.
 *  Returns null on miss. Real implementation joins pending_extraction →
 *  procedure_result / lists / prescriptions / patient_data by source_doc_id
 *  and reconstructs the strict-schema JSON. */
export interface DbExtractionLookup {
    fetch(args: { patientId: string; documentId: string }): Promise<ExtractionResult | null>;
}

/** Render a document at `file_path` to one or more page images for the VLM.
 *  Real implementation uses pdfjs-dist; tests inject a stub returning fixed
 *  bytes so they remain hermetic. */
export interface PageRenderer {
    render(args: { filePath: string }): Promise<{ pages: ReadonlyArray<Uint8Array> }>;
}

export interface BuildAttachAndExtractDeps {
    readonly resolver: DocumentResolver;
    readonly sessionStore: ExtractionSessionStore;
    readonly dbLookup: DbExtractionLookup;
    readonly renderer: PageRenderer;
    readonly vlm: VlmClient;
    /** Accessor for the conversation_id from ToolContext when the
     *  Accept-for-Conversation path applies. The W1 ToolContext doesn't
     *  carry conversation_id; the orchestrator passes it via this hook
     *  when invoking the handler from the LangGraph intake-extractor node. */
    readonly conversationId?: () => string | undefined;
}

interface ParsedInput {
    patientId: string;
    filePath: string;
    docType: ExtractionDocType;
}

function parseInput(input: unknown): ParsedInput | { error: string } {
    if (!validate(input)) {
        return { error: validate.errors?.[0]?.message ?? 'invalid input' };
    }
    const obj = input as { patient_id: string; file_path: string; doc_type: ExtractionDocType };
    return {
        patientId: obj.patient_id,
        filePath: obj.file_path,
        docType: obj.doc_type,
    };
}

export function buildAttachAndExtract(deps: BuildAttachAndExtractDeps): ToolHandler {
    return {
        definition,
        async execute(input: unknown, ctx: ToolContext): Promise<ToolResult> {
            const parsed = parseInput(input);
            if ('error' in parsed) {
                return invalidInput(parsed.error);
            }
            // Authorization: the patient_id parameter MUST match the JWT-bound
            // patient context. The orchestrator already validates this at
            // the HTTP layer; we re-check defensively here.
            if (parsed.patientId !== String(ctx.patientId)) {
                return { status: 'denied', error: 'patient_mismatch' };
            }

            const { documentId } = await deps.resolver.resolve(parsed.filePath);

            // Tier 1: Redis conversation-scoped extraction.
            const conversationId = deps.conversationId?.();
            if (conversationId) {
                const cached = await deps.sessionStore.get({ conversationId, documentId });
                if (cached) {
                    return makeResult(cached, 'session');
                }
            }

            // Tier 2: OpenEMR accepted_db rows.
            const fromDb = await deps.dbLookup.fetch({
                patientId: parsed.patientId,
                documentId,
            });
            if (fromDb) {
                return makeResult(fromDb, 'db');
            }

            // Tier 3: VLM cold path — extraction NOT auto-persisted.
            const { pages } = await deps.renderer.render({ filePath: parsed.filePath });
            const extracted = await runExtraction(deps.vlm, {
                docType: parsed.docType,
                documentId,
                pageImages: pages,
            });

            // Even on schema-invalid extraction we return the data so the
            // caller can surface the problem; humanReviewed is false so the
            // answerer knows to caveat its citation.
            const result: ExtractionResult = {
                docType: parsed.docType,
                documentId,
                data: extracted.data,
                humanReviewed: false,
                tier: 'vlm',
            };
            return {
                status: extracted.validationErrors.length === 0 ? 'ok' : 'error',
                data: {
                    ...result,
                    validation_errors: extracted.validationErrors,
                    tokens_in: extracted.tokensIn,
                    tokens_out: extracted.tokensOut,
                },
                error: extracted.validationErrors.length === 0 ? undefined : 'extraction_invalid',
            };
        },
    };
}

function makeResult(result: ExtractionResult, tier: ExtractionTier): ToolResult {
    // Re-validate persisted result against schema as defense-in-depth.
    const validate = validatorForDocType(result.docType);
    const valid = validate(result.data);
    return {
        status: valid ? 'ok' : 'error',
        data: {
            ...result,
            tier,
        },
        error: valid ? undefined : 'persisted_extraction_invalid',
    };
}

export const attachAndExtractDefinition = definition;
export const attachAndExtractInputSchema = inputSchema;
