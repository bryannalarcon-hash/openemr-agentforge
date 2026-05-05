/**
 * StateAnnotation for the W2 supervisor graph.
 *
 * Reducers:
 *   - messages: append (preserves conversation history across nodes)
 *   - citations: append (every worker contributes; final answer carries union)
 *   - last_worker / verifier_result / critic_result: replace
 *
 * @package   AgentForge
 */

import { Annotation } from '@langchain/langgraph';
import type { Citation } from '../types/citations.ts';

/** Routing decision emitted by the supervisor node. */
export type SupervisorWorker =
    | 'intake_extractor'
    | 'evidence_retriever'
    | 'answerer';

/** Raw message for state. We keep it loose (object with role/content) so we
 *  do NOT take a hard dependency on @langchain/core's Message classes from
 *  this layer; the answerer node handles the conversion. */
export interface GraphMessage {
    role: 'user' | 'assistant' | 'tool' | 'system';
    content: string;
    /** Optional — node that produced this message (for trace inspection). */
    node?: string;
}

export interface VerifierVerdict {
    pass: boolean;
    failures: ReadonlyArray<{ reason: string; citation?: Citation }>;
    revisionAttempts: number;
}

export interface CriticVerdict {
    pass: boolean;
    failures: ReadonlyArray<{ kind: 'uncited' | 'unsafe_action'; reason: string }>;
    revisionAttempts: number;
}

export const W2GraphState = Annotation.Root({
    messages: Annotation<GraphMessage[]>({
        reducer: (left, right) => left.concat(right),
        default: () => [],
    }),
    patient_id: Annotation<string>({
        reducer: (_, right) => right,
        default: () => '',
    }),
    conversation_id: Annotation<string>({
        reducer: (_, right) => right,
        default: () => '',
    }),
    last_worker: Annotation<SupervisorWorker | undefined>({
        reducer: (_, right) => right,
        default: () => undefined,
    }),
    citations: Annotation<Citation[]>({
        reducer: (left, right) => left.concat(right),
        default: () => [],
    }),
    verifier_result: Annotation<VerifierVerdict | undefined>({
        reducer: (_, right) => right,
        default: () => undefined,
    }),
    critic_result: Annotation<CriticVerdict | undefined>({
        reducer: (_, right) => right,
        default: () => undefined,
    }),
    /** The supervisor's last routing reason (string) — surfaced in traces. */
    routing_reason: Annotation<string | undefined>({
        reducer: (_, right) => right,
        default: () => undefined,
    }),
    /** Latest extraction handoff — populated by intake_extractor for downstream nodes. */
    last_extraction: Annotation<unknown>({
        reducer: (_, right) => right,
        default: () => undefined,
    }),
    /** Latest evidence chunks — populated by evidence_retriever. */
    last_evidence: Annotation<unknown>({
        reducer: (_, right) => right,
        default: () => undefined,
    }),
    /** Final answer text. Populated by answerer; consumed by verifier + UI. */
    final_answer: Annotation<string | undefined>({
        reducer: (_, right) => right,
        default: () => undefined,
    }),
});

export type W2GraphStateType = typeof W2GraphState.State;
