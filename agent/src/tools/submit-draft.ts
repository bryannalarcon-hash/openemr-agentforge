/**
 * submit_draft — supervisor sub-agent terminator.
 *
 * The supervisor LLM calls `submit_draft` when it has gathered enough
 * evidence to draft an answer. Unlike `submit_final_answer`:
 *
 *   - The schema does NOT require a citations array. The supervisor's
 *     LLM produces text with `[claim:N]` markers; the citation_finder
 *     sub-agent attaches RAG-derived citations to those markers AFTER
 *     this tool returns.
 *   - The handler does NOT run the verifier. Verification is handled
 *     by the judge_b sub-agent inside tool.submit_final_answer once
 *     citation_finder has attached citations. Running it here would
 *     reject every draft (no citations yet).
 *
 * The handler returns `{status:'ok', data:{draft}}` so the loop runner
 * (parameterized with terminalToolName='submit_draft') terminates and
 * yields a `final` event. The supervisor controller catches that
 * event, extracts the draft, runs citation_finder, and then calls the
 * real submit_final_answer tool with the cited answer.
 *
 * @package   AgentForge
 */

import type { Citation, FinalAnswer } from '../types/citations.ts';
import type {
    JSONSchema,
    ToolContext,
    ToolDefinition,
    ToolHandler,
    ToolResult,
} from '../types/tools.ts';

import { compile, invalidInput } from './internal/validate.ts';

const inputSchema: JSONSchema = {
    type: 'object',
    properties: {
        answer: {
            type: 'string',
            minLength: 1,
            description:
                'Plain-text draft answer for the clinician. Use [claim:1], '
                + '[claim:2], … markers in the text wherever a guideline-grounded '
                + 'fact appears. Citations will be attached by the citation finder.',
        },
        confidence: {
            type: 'string',
            enum: ['high', 'medium', 'low'],
        },
        // Optional FHIR citations the LLM was certain about. Most cites
        // (especially guideline ones) are filled by citation_finder, but
        // chart-grounded claims (e.g. "patient is on lisinopril") are
        // best cited by the LLM itself with a Class-A FHIR resource id.
        // The schema mirrors submit_final_answer for forward compatibility.
        citations: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    resource_type: { type: 'string', minLength: 1 },
                    resource_id: { type: 'string', minLength: 1 },
                    claim: { type: 'string', minLength: 1 },
                    field: { type: 'string' },
                    source_version_id: { type: 'string' },
                    source_type: {
                        type: 'string',
                        enum: ['fhir', 'document', 'guideline'],
                    },
                    page_or_section: { type: 'string' },
                    field_or_chunk_id: { type: 'string' },
                    quote_or_value: { type: 'string' },
                    bbox: {
                        type: 'array',
                        items: { type: 'number' },
                        minItems: 4,
                        maxItems: 4,
                    },
                },
                required: ['resource_type', 'resource_id', 'claim'],
                additionalProperties: false,
            },
            description:
                'Optional FHIR / document citations the LLM is certain about. '
                + 'Guideline citations are added by the citation_finder sub-agent.',
        },
        uncertainties: {
            type: 'array',
            items: { type: 'string' },
        },
        refusals: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    topic: { type: 'string' },
                    reason: { type: 'string' },
                },
                required: ['topic', 'reason'],
                additionalProperties: false,
            },
        },
    },
    required: ['answer', 'confidence'],
    additionalProperties: false,
};

const validate = compile(inputSchema);

interface RawCitation {
    resource_type: string;
    resource_id: string;
    claim: string;
    field?: string;
    source_version_id?: string;
    source_type?: 'fhir' | 'document' | 'guideline';
    page_or_section?: string;
    field_or_chunk_id?: string;
    quote_or_value?: string;
    bbox?: [number, number, number, number];
}

interface RawSubmitDraft {
    answer: string;
    confidence: 'high' | 'medium' | 'low';
    citations?: RawCitation[];
    uncertainties?: string[];
    refusals?: { topic: string; reason: string }[];
}

function rawToCitation(c: RawCitation): Citation {
    const cite: Citation = {
        resourceType: c.resource_type,
        resourceId: c.resource_id,
        claim: c.claim,
    };
    if (c.field !== undefined) cite.field = c.field;
    if (c.source_version_id !== undefined) cite.sourceVersionId = c.source_version_id;
    if (c.source_type !== undefined) cite.source_type = c.source_type;
    if (c.page_or_section !== undefined) cite.page_or_section = c.page_or_section;
    if (c.field_or_chunk_id !== undefined) cite.field_or_chunk_id = c.field_or_chunk_id;
    if (c.quote_or_value !== undefined) cite.quote_or_value = c.quote_or_value;
    if (c.bbox !== undefined) cite.bbox = c.bbox;
    return cite;
}

/** Convert the validated raw input into the loop-runner-friendly FinalAnswer
 *  shape. The loop runner's `extractFinalAnswerFromInput` reads
 *  resource_type/resource_id/claim out of citations; here citations may
 *  be empty, which is allowed for drafts. */
export function buildDraft(raw: RawSubmitDraft): FinalAnswer {
    const citations: Citation[] = (raw.citations ?? []).map(rawToCitation);
    const draft: FinalAnswer = {
        answer: raw.answer,
        citations,
        confidence: raw.confidence,
    };
    if (raw.uncertainties !== undefined) draft.uncertainties = raw.uncertainties;
    if (raw.refusals !== undefined) draft.refusals = raw.refusals;
    return draft;
}

export const definition: ToolDefinition = {
    name: 'submit_draft',
    description:
        'Call this when you have gathered enough evidence to write a draft answer. '
        + 'Use [claim:1], [claim:2], … markers in the answer text wherever a '
        + "guideline-grounded fact appears — the citation finder will attach a "
        + 'guideline citation to each marker. You may include FHIR citations for '
        + 'chart-grounded claims (e.g. medication present), but you do NOT need to '
        + 'cite guideline content yourself; that is the citation finder\'s job. '
        + 'The judge B sub-agent verifies all citations after this returns.',
    input_schema: inputSchema,
};

/**
 * Build the submit_draft handler. The handler:
 *   1. Validates the input against the schema.
 *   2. Builds a FinalAnswer-shaped draft (citations may be empty).
 *   3. Returns {status:'ok', data:{final, draft:true}} so the loop
 *      runner terminates with the draft and the supervisor controller
 *      takes over.
 *
 * Intentionally no verifier call here — verification is the judge_b
 * sub-agent's job, after citation_finder has attached citations.
 */
export function buildSubmitDraft(): ToolHandler {
    const execute: ToolHandler['execute'] = async (
        input: unknown,
        _ctx: ToolContext,
    ): Promise<ToolResult> => {
        if (!validate(input)) {
            return invalidInput('expected {answer, confidence, citations?[]}');
        }
        const draft = buildDraft(input as RawSubmitDraft);
        return {
            status: 'ok',
            data: { final: draft, draft: true },
        };
    };
    return { definition, execute };
}
