/**
 * verifier node — wraps the W1 verifier (extended in Wave 0 with
 * source_type dispatch for document + guideline citations).
 *
 * Reads the answerer's final_answer + citations off state, runs them
 * through the verifier, and emits a verdict. On failure with attempts
 * left we route back to the answerer for one revision; on second-skip
 * we trip the refusal terminator (handled by the supervisor edge).
 *
 * @package   AgentForge
 */

import type { Citation, FinalAnswer } from '../../types/citations.ts';
import type { Verifier, VerificationContext, VerificationResult } from '../../types/verify.ts';
import type { VerifierVerdict, W2GraphStateType } from '../state.ts';

export interface VerifierNodeDeps {
    readonly verifier: Verifier;
    readonly buildContext: (state: W2GraphStateType) => VerificationContext;
    /** Maximum revision attempts before refusal. W1 default: 1. */
    readonly maxRevisions?: number;
}

export function buildVerifierNode(deps: VerifierNodeDeps) {
    const maxRevisions = deps.maxRevisions ?? 1;
    return async (state: W2GraphStateType): Promise<Partial<W2GraphStateType>> => {
        const answer: FinalAnswer = {
            answer: state.final_answer ?? '',
            citations: state.citations,
            confidence: 'medium',
        };
        const ctx = deps.buildContext(state);
        const result: VerificationResult = await deps.verifier.verify(answer, ctx);
        const prior = state.verifier_result;
        const revisionAttempts = (prior?.revisionAttempts ?? 0) + (result.pass ? 0 : 1);
        const verdict: VerifierVerdict = {
            pass: result.pass,
            failures: result.failures.map((f) => failureToVerdict(f.citation, f.reason)),
            revisionAttempts,
        };
        // On revision-out we surface the refusal in final_answer.
        const update: Partial<W2GraphStateType> = { verifier_result: verdict };
        if (!result.pass && revisionAttempts > maxRevisions) {
            update.final_answer = REFUSAL_TEXT;
        }
        return update;
    };
}

const REFUSAL_TEXT =
    'I can\'t answer this confidently — the verifier could not ground the response in the patient record after one revision attempt. Please review the chart directly.';

function failureToVerdict(citation: Citation | undefined, reason?: string): VerifierVerdict['failures'][number] {
    return { reason: reason ?? 'unsupported', citation };
}

/**
 * Edge predicate consumed by the supervisor StateGraph. Returns the next
 * node id given the verifier verdict.
 */
export function verifierRoute(state: W2GraphStateType, maxRevisions = 1): 'answerer' | '__end__' {
    const v = state.verifier_result;
    if (!v) return '__end__';
    if (v.pass) return '__end__';
    if (v.revisionAttempts > maxRevisions) return '__end__';
    return 'answerer';
}
