/**
 * W2 supervisor StateGraph — wires the supervisor node + 4 worker nodes
 * (intake_extractor, evidence_retriever, answerer, verifier) into an
 * inspectable orchestration graph.
 *
 * Edges:
 *   START         → supervisor
 *   supervisor    → conditional: intake_extractor | evidence_retriever | answerer
 *   intake_extractor    → supervisor (loop back; supervisor decides next step)
 *   evidence_retriever  → supervisor
 *   answerer            → verifier
 *   verifier            → conditional: answerer (revision) | __end__ (pass / refused)
 *
 * Graph state lives in `agent/src/graph/state.ts`. Node implementations
 * are dependency-injected so tests + production wire different verifiers,
 * tools, and LLM clients.
 *
 * @package   AgentForge
 */

import { END, START, StateGraph } from '@langchain/langgraph';

import type { ToolHandler, ToolContext } from '../types/tools.ts';
import type { Verifier, VerificationContext } from '../types/verify.ts';
import { W2GraphState, type W2GraphStateType } from './state.ts';
import { buildAnswererNode, type AnswererInvocation } from './nodes/answerer.ts';
import {
    buildEvidenceRetrieverNode,
    type EvidenceRetrieverContext,
} from './nodes/evidence-retriever.ts';
import {
    buildIntakeExtractorNode,
    type IntakeExtractorContext,
} from './nodes/intake-extractor.ts';
import { buildSupervisorNode, type SupervisorDecider } from './nodes/supervisor.ts';
import { buildVerifierNode, verifierRoute } from './nodes/verifier.ts';

export interface BuildSupervisorGraphDeps {
    readonly attachAndExtract: ToolHandler;
    readonly retrieveEvidence: ToolHandler;
    readonly verifier: Verifier;
    readonly supervisorDecider: SupervisorDecider;
    readonly answererInvocation: AnswererInvocation;
    readonly intakeExtractorContext: IntakeExtractorContext;
    readonly evidenceRetrieverContext: EvidenceRetrieverContext;
    readonly buildVerificationContext: (state: W2GraphStateType) => VerificationContext;
    readonly maxRevisions?: number;
}

export type SupervisorGraph = ReturnType<typeof buildSupervisorGraph>;

export function buildSupervisorGraph(deps: BuildSupervisorGraphDeps) {
    const maxRevisions = deps.maxRevisions ?? 1;

    const graph = new StateGraph(W2GraphState)
        .addNode('supervisor', buildSupervisorNode({ decider: deps.supervisorDecider }))
        .addNode(
            'intake_extractor',
            buildIntakeExtractorNode(deps.attachAndExtract, deps.intakeExtractorContext),
        )
        .addNode(
            'evidence_retriever',
            buildEvidenceRetrieverNode(deps.retrieveEvidence, deps.evidenceRetrieverContext),
        )
        .addNode('answerer', buildAnswererNode(deps.answererInvocation))
        .addNode(
            'verifier',
            buildVerifierNode({
                verifier: deps.verifier,
                buildContext: deps.buildVerificationContext,
                maxRevisions,
            }),
        )
        .addEdge(START, 'supervisor')
        .addConditionalEdges(
            'supervisor',
            (state: W2GraphStateType) => state.last_worker ?? 'answerer',
            {
                intake_extractor: 'intake_extractor',
                evidence_retriever: 'evidence_retriever',
                answerer: 'answerer',
            },
        )
        .addEdge('intake_extractor', 'supervisor')
        .addEdge('evidence_retriever', 'supervisor')
        .addEdge('answerer', 'verifier')
        .addConditionalEdges('verifier', (state: W2GraphStateType) => verifierRoute(state, maxRevisions), {
            answerer: 'answerer',
            __end__: END,
        });

    return graph.compile();
}

/** Convenience wrapper used by the HTTP /chat handler. Constructs the
 *  initial state, invokes the graph with the supplied callbacks (which
 *  the dual-tracer pattern uses to nest spans under the HTTP envelope),
 *  and returns the final state. */
export async function runSupervisorGraph(
    graph: ReturnType<typeof buildSupervisorGraph>,
    args: {
        userMessage: string;
        patientId: string;
        conversationId: string;
        callbacks?: ReadonlyArray<unknown>;
        metadata?: Record<string, unknown>;
        recursionLimit?: number;
    },
): Promise<W2GraphStateType> {
    const initial: Partial<W2GraphStateType> = {
        messages: [{ role: 'user', content: args.userMessage }],
        patient_id: args.patientId,
        conversation_id: args.conversationId,
    };
    const config: Record<string, unknown> = {
        recursionLimit: args.recursionLimit ?? 25,
    };
    if (args.callbacks) {
        config['callbacks'] = args.callbacks;
    }
    if (args.metadata) {
        config['metadata'] = args.metadata;
    }
    return (await graph.invoke(initial, config)) as W2GraphStateType;
}

// Re-export so call sites don't need to import the whole tree.
export type { ToolHandler, ToolContext, Verifier };
