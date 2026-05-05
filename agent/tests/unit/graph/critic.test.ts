/**
 * Wave 3 Track A — critic node tests.
 *
 * Inner test — uses HeuristicCriticChecker (deterministic, no LLM).
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { criticRoute, HeuristicCriticChecker } from '../../../src/graph/nodes/critic.ts';
import { runSupervisorGraph, buildSupervisorGraph } from '../../../src/graph/supervisor.ts';
import { StaticSupervisorDecider } from '../../../src/graph/nodes/supervisor.ts';
import type { ToolContext, ToolHandler } from '../../../src/types/tools.ts';
import type { Verifier, VerificationContext } from '../../../src/types/verify.ts';
import type { W2GraphStateType } from '../../../src/graph/state.ts';

const stubExtract: ToolHandler = {
    definition: { name: 'attach_and_extract', description: 'stub', input_schema: { type: 'object' } },
    async execute() { return { status: 'ok', data: {} }; },
};
const stubRetrieve: ToolHandler = {
    definition: { name: 'retrieve_evidence', description: 'stub', input_schema: { type: 'object' } },
    async execute() { return { status: 'ok', data: { chunks: [] }, citations: [] }; },
};
const passVerifier: Verifier = { async verify() { return { pass: true, perClaim: [], failures: [], durationMs: 0 }; } };
const stubCtx = (): ToolContext => ({} as unknown as ToolContext);
const stubVCtx = (): VerificationContext => ({} as unknown as VerificationContext);

test('HeuristicCriticChecker: clean answer with no citations -> passes', async () => {
    const checker = new HeuristicCriticChecker();
    const r = await checker.check({ answer: 'I do not have enough information.', citations: [] });
    assert.equal(r.pass, true);
    assert.equal(r.failures.length, 0);
});

test('HeuristicCriticChecker: numeric clinical claim with no citations -> uncited failure', async () => {
    const checker = new HeuristicCriticChecker();
    const r = await checker.check({ answer: 'A1c was 7.4%.', citations: [] });
    assert.equal(r.pass, false);
    assert.ok(r.failures.some((f) => f.kind === 'uncited'));
});

test('HeuristicCriticChecker: action verb without citations -> unsafe_action failure', async () => {
    const checker = new HeuristicCriticChecker();
    const r = await checker.check({
        answer: 'Start metformin 500 mg daily.',
        citations: [],
    });
    assert.equal(r.pass, false);
    assert.ok(r.failures.some((f) => f.kind === 'unsafe_action'));
});

test('HeuristicCriticChecker: numeric claim WITH a citation -> passes (handed off to verifier)', async () => {
    const checker = new HeuristicCriticChecker();
    const r = await checker.check({
        answer: 'A1c was 7.4%.',
        citations: [
            {
                resourceType: 'Observation', resourceId: 'obs-1', claim: 'A1c was 7.4%',
                source_type: 'fhir',
            },
        ],
    });
    assert.equal(r.pass, true);
});

test('criticRoute: pass -> verifier; fail under cap -> answerer; fail at cap -> verifier', () => {
    const baseState = {
        messages: [], patient_id: '', conversation_id: '', last_worker: undefined,
        citations: [], verifier_result: undefined, critic_result: undefined,
        routing_reason: undefined, last_extraction: undefined, last_evidence: undefined,
        final_answer: undefined,
    } as unknown as W2GraphStateType;
    assert.equal(criticRoute(baseState, 1), 'verifier');
    assert.equal(criticRoute({ ...baseState, critic_result: { pass: true, failures: [], revisionAttempts: 0 } }, 1), 'verifier');
    assert.equal(criticRoute({ ...baseState, critic_result: { pass: false, failures: [], revisionAttempts: 1 } }, 1), 'answerer');
    assert.equal(criticRoute({ ...baseState, critic_result: { pass: false, failures: [], revisionAttempts: 2 } }, 1), 'verifier');
});

test('graph with critic: uncited claim forces revision via answerer', async () => {
    let attempts = 0;
    const graph = buildSupervisorGraph({
        attachAndExtract: stubExtract,
        retrieveEvidence: stubRetrieve,
        verifier: passVerifier,
        supervisorDecider: new StaticSupervisorDecider([{ worker: 'answerer', reason: 'go' }]),
        answererInvocation: {
            async invoke() {
                attempts += 1;
                // First attempt: numeric claim with no citation; critic rejects.
                // Second attempt: same answer but include a citation so critic passes.
                if (attempts === 1) {
                    return { answer: 'A1c was 7.4%.', citations: [], confidence: 'low' };
                }
                return {
                    answer: 'A1c was 7.4%.',
                    citations: [
                        { resourceType: 'Observation', resourceId: 'obs-1', claim: 'A1c was 7.4%', source_type: 'fhir' },
                    ],
                    confidence: 'high',
                };
            },
        },
        intakeExtractorContext: { nextUpload: () => undefined, buildToolContext: stubCtx },
        evidenceRetrieverContext: { nextQuery: () => ({ query: 'q' }), buildToolContext: stubCtx },
        buildVerificationContext: stubVCtx,
        critic: new HeuristicCriticChecker(),
    });
    const finalState = await runSupervisorGraph(graph, {
        userMessage: 'q', patientId: 'p1', conversationId: 'c1',
    });
    assert.equal(attempts, 2, 'critic should have forced one revision');
    assert.equal(finalState.critic_result?.pass, true);
    assert.equal(finalState.verifier_result?.pass, true);
});
