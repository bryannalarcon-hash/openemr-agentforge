/**
 * answerer node — wraps the existing W1 loop runner.
 *
 * The loop runner is a self-contained orchestrator that takes a chat
 * message + tool registry + verifier and returns a final FinalAnswer.
 * From the graph's perspective it's a black-box "compose grounded answer
 * given the accumulated state" step.
 *
 * In practice the W1 loop runner already handles tool dispatch, the
 * verifier loop, the LoopGuard, and the hard-ceiling — so the answerer
 * node is intentionally thin. We pass through state.last_extraction and
 * state.last_evidence as priming context (so the loop runner doesn't
 * re-call workers it doesn't need to).
 *
 * Production wires the real loop runner. Tests inject a stub that returns
 * a canned FinalAnswer so the graph's routing + state-update behavior
 * can be exercised hermetically.
 *
 * @package   AgentForge
 */

import type { Citation, FinalAnswer } from '../../types/citations.ts';
import type { W2GraphStateType } from '../state.ts';

export interface AnswererInvocation {
    invoke(args: {
        userMessage: string;
        patientId: string;
        conversationId: string;
        priming: {
            extraction?: unknown;
            evidence?: unknown;
        };
    }): Promise<FinalAnswer>;
}

export function buildAnswererNode(invocation: AnswererInvocation) {
    return async (state: W2GraphStateType): Promise<Partial<W2GraphStateType>> => {
        const lastUser = [...state.messages].reverse().find((m) => m.role === 'user');
        const final = await invocation.invoke({
            userMessage: lastUser?.content ?? '',
            patientId: state.patient_id,
            conversationId: state.conversation_id,
            priming: {
                extraction: state.last_extraction,
                evidence: state.last_evidence,
            },
        });
        return {
            final_answer: final.answer,
            citations: dedupeCitations(state.citations, final.citations),
            messages: [
                {
                    role: 'assistant',
                    node: 'answerer',
                    content: final.answer,
                },
            ],
        };
    };
}

function dedupeCitations(existing: ReadonlyArray<Citation>, incoming: ReadonlyArray<Citation>): Citation[] {
    const seen = new Set(existing.map(citationKey));
    const additions: Citation[] = [];
    for (const c of incoming) {
        const k = citationKey(c);
        if (!seen.has(k)) {
            seen.add(k);
            additions.push(c);
        }
    }
    return additions;
}

function citationKey(c: Citation): string {
    return `${c.source_type ?? 'fhir'}|${c.resourceType}|${c.resourceId}|${c.field_or_chunk_id ?? ''}`;
}
