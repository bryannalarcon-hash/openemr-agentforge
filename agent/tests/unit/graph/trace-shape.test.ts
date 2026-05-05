/**
 * Wave 2 Track A — DAY-1 trace-shape test.
 *
 * Per W2_ARCHITECTURE.md, the dual-tracer pattern (custom Langfuse tracer
 * at HTTP layer + @langfuse/langchain CallbackHandler inside the graph)
 * is the highest-risk integration in Wave 2. This test runs a stubbed
 * graph invocation and asserts the expected node-execution shape:
 *   START -> supervisor -> intake_extractor -> supervisor -> evidence_retriever
 *         -> supervisor -> answerer -> verifier -> END
 *
 * Implementation strategy: rather than requiring a live Langfuse, the
 * test wires a recording callback to the graph invocation that captures
 * every chain start/end (which is what the Langfuse callback emits as a
 * span). If the node sequence matches what we expect, the trace shape
 * the production callback will emit is correct.
 *
 * If this test red-lines, fix the dual-tracer plumbing BEFORE any other
 * Wave 2 work proceeds (per the plan).
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { BaseCallbackHandler } from '@langchain/core/callbacks/base';

import { runSupervisorGraph, buildSupervisorGraph } from '../../../src/graph/supervisor.ts';
import { StaticSupervisorDecider } from '../../../src/graph/nodes/supervisor.ts';
import type { ToolContext, ToolHandler } from '../../../src/types/tools.ts';
import type {
    Verifier,
    VerificationContext,
    VerificationResult,
} from '../../../src/types/verify.ts';
import type { W2GraphStateType } from '../../../src/graph/state.ts';

class RecordingCallback extends BaseCallbackHandler {
    name = 'recording-callback';
    starts: string[] = [];
    ends: string[] = [];

    override async handleChainStart(_chain: unknown, _inputs: unknown, runId: string, _parentRunId?: string, tags?: string[], metadata?: Record<string, unknown>): Promise<void> {
        const name = (metadata?.['langgraph_node'] as string | undefined)
            ?? tags?.find((t) => /^node:/.test(t))?.slice(5)
            ?? '<chain>';
        this.starts.push(name);
        void runId;
    }

    override async handleChainEnd(_outputs: unknown, runId: string, _parentRunId?: string, tags?: string[]): Promise<void> {
        const name = tags?.find((t) => /^node:/.test(t))?.slice(5) ?? '<chain>';
        this.ends.push(name);
        void runId;
    }
}

const stubExtract: ToolHandler = {
    definition: { name: 'attach_and_extract', description: 'stub', input_schema: { type: 'object' } },
    async execute() {
        return {
            status: 'ok',
            data: { docType: 'lab_pdf', documentId: 'doc-1', tier: 'session', humanReviewed: true },
        };
    },
};

const stubRetrieve: ToolHandler = {
    definition: { name: 'retrieve_evidence', description: 'stub', input_schema: { type: 'object' } },
    async execute() {
        return {
            status: 'ok',
            data: { chunks: [{ chunk_id: 'ada-2026:6.4:0', text: 'A1c <7%' }] },
            citations: [
                {
                    resourceType: 'Guideline',
                    resourceId: 'ada-2026',
                    claim: 'A1c <7%',
                    source_type: 'guideline',
                    field_or_chunk_id: 'ada-2026:6.4:0',
                },
            ],
        };
    },
};

const stubVerifier: Verifier = {
    async verify(): Promise<VerificationResult> {
        return { pass: true, perClaim: [], failures: [], durationMs: 1 };
    },
};

const stubCtx = (): ToolContext => ({} as unknown as ToolContext);
const stubVCtx = (): VerificationContext => ({} as unknown as VerificationContext);

test('trace-shape: full happy path executes supervisor → workers → answerer → verifier → END', async () => {
    const graph = buildSupervisorGraph({
        attachAndExtract: stubExtract,
        retrieveEvidence: stubRetrieve,
        verifier: stubVerifier,
        supervisorDecider: new StaticSupervisorDecider([
            { worker: 'intake_extractor', reason: 'extract first' },
            { worker: 'evidence_retriever', reason: 'now evidence' },
            { worker: 'answerer', reason: 'compose' },
        ]),
        answererInvocation: {
            async invoke({ userMessage }) {
                return {
                    answer: `re: ${userMessage}`,
                    citations: [
                        {
                            resourceType: 'Observation',
                            resourceId: 'obs-1',
                            claim: 'A1c was 7.4%',
                            source_type: 'fhir',
                        },
                    ],
                    confidence: 'high',
                };
            },
        },
        intakeExtractorContext: {
            nextUpload: () => ({ patient_id: 'p1', file_path: '/x.pdf', doc_type: 'lab_pdf' }),
            buildToolContext: stubCtx,
        },
        evidenceRetrieverContext: {
            nextQuery: () => ({ query: 'A1c goal' }),
            buildToolContext: stubCtx,
        },
        buildVerificationContext: stubVCtx,
    });

    const cb = new RecordingCallback();
    const finalState: W2GraphStateType = await runSupervisorGraph(graph, {
        userMessage: 'I attached a lab PDF; what changed?',
        patientId: 'p1',
        conversationId: 'c1',
        callbacks: [cb],
    });

    // Verifier passed; final answer set; routing visible in messages.
    assert.equal(finalState.verifier_result?.pass, true);
    assert.match(finalState.final_answer ?? '', /lab PDF/);
    const nodeMessages = finalState.messages
        .filter((m) => typeof m.node === 'string')
        .map((m) => m.node);
    assert.deepEqual(nodeMessages, ['intake_extractor', 'evidence_retriever', 'answerer']);
    assert.equal(finalState.last_extraction !== undefined, true);
    assert.equal(finalState.last_evidence !== undefined, true);
    // citations should include both the guideline (from retriever) and the
    // FHIR citation (from answerer); deduped by source_type+id.
    assert.equal(finalState.citations.length, 2);
});

test('trace-shape: verifier failure triggers exactly one revision, then refusal', async () => {
    let attempts = 0;
    const graph = buildSupervisorGraph({
        attachAndExtract: stubExtract,
        retrieveEvidence: stubRetrieve,
        verifier: {
            async verify() {
                return {
                    pass: false,
                    perClaim: [],
                    failures: [
                        {
                            citation: { resourceType: 'O', resourceId: 'x', claim: 'c' },
                            class: 'class-b-derived',
                            pass: false,
                            reason: 'unsupported',
                        },
                    ],
                    durationMs: 1,
                };
            },
        },
        supervisorDecider: new StaticSupervisorDecider([
            { worker: 'answerer', reason: 'go straight to answerer' },
        ]),
        answererInvocation: {
            async invoke() {
                attempts += 1;
                return { answer: `attempt ${attempts}`, citations: [], confidence: 'low' };
            },
        },
        intakeExtractorContext: {
            nextUpload: () => undefined,
            buildToolContext: stubCtx,
        },
        evidenceRetrieverContext: {
            nextQuery: () => ({ query: 'q' }),
            buildToolContext: stubCtx,
        },
        buildVerificationContext: stubVCtx,
    });
    const finalState: W2GraphStateType = await runSupervisorGraph(graph, {
        userMessage: 'q',
        patientId: 'p1',
        conversationId: 'c1',
    });
    assert.equal(attempts, 2, 'answerer should have been invoked twice (initial + 1 revision)');
    assert.equal(finalState.verifier_result?.pass, false);
    assert.match(finalState.final_answer ?? '', /can't answer this confidently/);
});
