/**
 * submit_final_answer — terminator. The LLM calls this when it believes
 * it has enough evidence to answer; the loop runner uses a successful
 * call as the explicit termination signal (ARCHITECTURE.md §4.11 stop
 * condition #1).
 *
 * Behavior:
 *   1. Validate the input shape against the JSON Schema below.
 *   2. Build a FinalAnswer DTO from the validated input.
 *   3. Invoke Verifier.verify(answer, ctx).
 *   4. On `pass: true`  → return {status: 'ok', data: {final, verification}}.
 *      On `pass: false` → return {status: 'error', error: 'verification_failed',
 *                              data: {failures}} so the LLM can revise.
 *
 * The Verifier needs a VerificationContext, not a ToolContext. We build
 * the verification context here from the tool context plus the JudgeLlm
 * the registry factory was given.
 *
 * @package   AgentForge
 */

import type { Citation, FinalAnswer } from '../types/citations.ts';
import type { JSONSchema, ToolContext, ToolDefinition, ToolHandler, ToolResult } from '../types/tools.ts';
import type { JudgeLlm, VerificationContext, Verifier } from '../types/verify.ts';

import { compile, invalidInput } from './internal/validate.ts';

const inputSchema: JSONSchema = {
    type: 'object',
    properties: {
        answer: {
            type: 'string',
            minLength: 1,
            description: 'Plain-text answer for the clinician.',
        },
        citations: {
            type: 'array',
            minItems: 1,
            items: {
                type: 'object',
                properties: {
                    resource_type: { type: 'string', minLength: 1 },
                    resource_id: { type: 'string', minLength: 1 },
                    claim: { type: 'string', minLength: 1 },
                    field: { type: 'string' },
                    source_version_id: { type: 'string' },
                    // W2 citation extensions. Optional; default for `source_type`
                    // is 'fhir' so existing W1 sites continue to work unchanged.
                    // When the LLM references an attached-document fact (the
                    // Accept-for-Conversation path) it MUST set source_type
                    // to 'document' and supply quote_or_value so the verifier
                    // can route through the document path instead of the
                    // FHIR refetch (which would fail for DocumentReference
                    // citations on locally-uploaded files).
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
            description: 'Every claim in the answer must be cited to a resource.',
        },
        confidence: {
            type: 'string',
            enum: ['high', 'medium', 'low'],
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
    required: ['answer', 'citations', 'confidence'],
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

interface RawSubmit {
    answer: string;
    citations: RawCitation[];
    confidence: 'high' | 'medium' | 'low';
    uncertainties?: string[];
    refusals?: { topic: string; reason: string }[];
}

function buildAnswer(raw: RawSubmit): FinalAnswer {
    const citations: Citation[] = raw.citations.map((c) => {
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
    });
    const answer: FinalAnswer = {
        answer: raw.answer,
        citations,
        confidence: raw.confidence,
    };
    if (raw.uncertainties !== undefined) answer.uncertainties = raw.uncertainties;
    if (raw.refusals !== undefined) answer.refusals = raw.refusals;
    return answer;
}

export const definition: ToolDefinition = {
    name: 'submit_final_answer',
    description:
        'Call this AFTER you have gathered enough evidence to answer. Calling it ends the conversation ' +
        'and surfaces your answer to the clinician. Every claim must cite the resource_type and ' +
        'resource_id that supports it. The verifier will re-fetch each cited resource; if any claim ' +
        'fails verification you will get one revision attempt.',
    input_schema: inputSchema,
};

export interface SubmitFinalAnswerDeps {
    readonly verifier: Verifier;
    readonly judgeLlm: JudgeLlm;
}

/**
 * Build the submit_final_answer ToolHandler with a captured Verifier and
 * JudgeLlm. The factory pattern keeps the tool's signature
 * (`(input, ctx) => ToolResult`) identical to every other tool while
 * still letting it reach the verification dependencies.
 */
export function buildSubmitFinalAnswer(deps: SubmitFinalAnswerDeps): ToolHandler {
    const { verifier, judgeLlm } = deps;

    const execute: ToolHandler['execute'] = async (input: unknown, ctx: ToolContext): Promise<ToolResult> => {
        if (!validate(input)) {
            return invalidInput('expected {answer, citations[], confidence}');
        }

        const answer = buildAnswer(input as RawSubmit);
        const verifyCtx: VerificationContext = {
            patientId: ctx.patientId,
            userId: ctx.userId,
            authToken: ctx.authToken,
            fhir: ctx.fhir,
            knowledge: ctx.knowledge,
            judgeLlm,
        };
        const result = await verifier.verify(answer, verifyCtx);
        if (result.pass) {
            return {
                status: 'ok',
                data: {
                    final: answer,
                    verification: { durationMs: result.durationMs, verifiedClaims: result.perClaim.length },
                },
            };
        }
        return {
            status: 'error',
            error: 'verification_failed',
            data: {
                failures: result.failures.map((f) => ({
                    citation: f.citation,
                    class: f.class,
                    reason: f.reason,
                })),
                durationMs: result.durationMs,
            },
        };
    };

    return { definition, execute };
}
