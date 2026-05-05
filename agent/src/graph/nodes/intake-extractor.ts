/**
 * intake_extractor node — wraps the attach_and_extract tool.
 *
 * Reads the latest user message for an upload reference, calls the tool,
 * stores the result on state.last_extraction, and appends a synthetic
 * tool-result assistant message so subsequent nodes can see what was
 * extracted.
 *
 * Each invocation emits an `attach_and_extract.tier` span attribute
 * (session | db | vlm) via the tool itself.
 *
 * @package   AgentForge
 */

import type { ToolContext, ToolHandler } from '../../types/tools.ts';
import type { W2GraphStateType } from '../state.ts';

export interface IntakeExtractorContext {
    /** Pull the latest upload reference from state for the supervisor.
     *  Real production code parses the user's message; tests pass a
     *  pre-built reference into state metadata. */
    readonly nextUpload: (state: W2GraphStateType) => {
        patient_id: string;
        file_path: string;
        doc_type: 'lab_pdf' | 'intake_form' | 'medication_list';
    } | undefined;
    readonly buildToolContext: (state: W2GraphStateType) => ToolContext;
}

export function buildIntakeExtractorNode(
    handler: ToolHandler,
    deps: IntakeExtractorContext,
) {
    return async (state: W2GraphStateType): Promise<Partial<W2GraphStateType>> => {
        const upload = deps.nextUpload(state);
        if (!upload) {
            return {
                last_extraction: { status: 'no_upload_ref' },
                messages: [
                    {
                        role: 'tool',
                        node: 'intake_extractor',
                        content: 'no upload reference in state; nothing to extract',
                    },
                ],
            };
        }
        const ctx = deps.buildToolContext(state);
        const result = await handler.execute(upload, ctx);
        return {
            last_extraction: result,
            messages: [
                {
                    role: 'tool',
                    node: 'intake_extractor',
                    content: JSON.stringify({
                        status: result.status,
                        tier: (result.data as { tier?: string } | undefined)?.tier,
                        document_id: (result.data as { documentId?: string } | undefined)?.documentId,
                    }),
                },
            ],
        };
    };
}
