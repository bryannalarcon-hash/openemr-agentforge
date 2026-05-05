/**
 * evidence_retriever node — wraps the retrieve_evidence tool.
 *
 * Reads the latest user/assistant query, calls the tool, stores chunks
 * on state.last_evidence, appends a tool-result message, and accumulates
 * citations on state.citations so the final answer can render them.
 *
 * @package   AgentForge
 */

import type { ToolContext, ToolHandler } from '../../types/tools.ts';
import type { W2GraphStateType } from '../state.ts';

export interface EvidenceRetrieverContext {
    readonly nextQuery: (state: W2GraphStateType) => { query: string; k?: number };
    readonly buildToolContext: (state: W2GraphStateType) => ToolContext;
}

export function buildEvidenceRetrieverNode(
    handler: ToolHandler,
    deps: EvidenceRetrieverContext,
) {
    return async (state: W2GraphStateType): Promise<Partial<W2GraphStateType>> => {
        const args = deps.nextQuery(state);
        const ctx = deps.buildToolContext(state);
        const result = await handler.execute(args, ctx);
        const chunks = (result.data as { chunks?: Array<{ chunk_id: string }> } | undefined)?.chunks ?? [];
        return {
            last_evidence: result,
            citations: result.citations ?? [],
            messages: [
                {
                    role: 'tool',
                    node: 'evidence_retriever',
                    content: JSON.stringify({
                        status: result.status,
                        chunk_count: chunks.length,
                        top_chunk: chunks[0]?.chunk_id,
                    }),
                },
            ],
        };
    };
}
