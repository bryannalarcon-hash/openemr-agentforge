/**
 * retrieve_evidence — W2 evidence-retriever worker tool.
 *
 * Wraps the hybrid Retriever (BM25 + dense + Cohere rerank) and surfaces
 * results to the LLM as `{chunks[], citations[]}` matching the spec's
 * citation contract.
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
import type { Retriever } from '../rag/retriever.ts';
import { compile, invalidInput } from './internal/validate.ts';

const MAX_K = 10;

const inputSchema: JSONSchema = {
    type: 'object',
    properties: {
        query: { type: 'string', minLength: 1 },
        k: { type: 'integer', minimum: 1, maximum: MAX_K },
    },
    required: ['query'],
    additionalProperties: false,
};

const validate = compile(inputSchema);

const definition: ToolDefinition = {
    name: 'retrieve_evidence',
    description: [
        'Retrieve clinical-guideline evidence relevant to a query (e.g.,',
        '"A1c goal in non-pregnant adults with T2DM"). Returns ranked chunks',
        'with source citations (guideline_id + section + chunk_id + verbatim',
        'or paraphrased text). The corpus covers USPSTF preventive screening,',
        'CDC adult immunization, NHLBI ATP III lipids, ADA glycemic targets,',
        'and 2017 ACC/AHA hypertension. Pass k=1..10 to control breadth.',
    ].join(' '),
    input_schema: inputSchema,
};

export interface BuildRetrieveEvidenceDeps {
    readonly retriever: Retriever;
    readonly defaultK?: number;
}

export function buildRetrieveEvidence(deps: BuildRetrieveEvidenceDeps): ToolHandler {
    const defaultK = deps.defaultK ?? 5;
    return {
        definition,
        async execute(input: unknown, _ctx: ToolContext): Promise<ToolResult> {
            void _ctx;
            if (!validate(input)) {
                return invalidInput(validate.errors?.[0]?.message ?? 'invalid input');
            }
            const obj = input as { query: string; k?: number };
            const { chunks } = await deps.retriever.retrieve({
                query: obj.query,
                k: obj.k ?? defaultK,
            });
            return {
                status: 'ok',
                data: {
                    chunks: chunks.map((c) => ({
                        guideline_id: c.guideline_id,
                        section: c.section,
                        chunk_id: c.chunk_id,
                        text: c.text,
                        rerank_score: c.rerank_score,
                    })),
                },
                citations: chunks.map((c) => c.citation),
            };
        },
    };
}

export const retrieveEvidenceDefinition = definition;
