/**
 * critic node — runs after the answerer, before the verifier.
 *
 * Two checks:
 *   1. Uncited claims: every clinical claim (medication, dose, lab value,
 *      recommendation) must be backed by a citation in state.citations[].
 *      A small Haiku 4.5 call decides which spans of the answer are
 *      "clinical claims" and whether each has a backing citation.
 *   2. Unsafe action suggestions: any new dose change, new med start, or
 *      "stop medication" suggestion must be grounded in either a guideline
 *      citation or a dose-rule (Class C verification handled by the
 *      verifier). The critic catches the suggestion *before* the verifier
 *      does and routes back to the answerer with a specific reason.
 *
 * The critic is dependency-injected. Tests inject a stub returning a
 * canned verdict; production wires a real ChatAnthropic-backed checker.
 *
 * Spec note (W2 §"Critic"): "Critic agent that rejects uncited claims or
 * unsafe action suggestions" — listed under Core, Extension, and Stretch.
 *
 * @package   AgentForge
 */

import type { Citation } from '../../types/citations.ts';
import type { CriticVerdict, W2GraphStateType } from '../state.ts';

export interface CriticChecker {
    check(args: {
        answer: string;
        citations: ReadonlyArray<Citation>;
    }): Promise<{
        pass: boolean;
        failures: ReadonlyArray<{ kind: 'uncited' | 'unsafe_action'; reason: string }>;
    }>;
}

export interface CriticNodeDeps {
    readonly checker: CriticChecker;
    /** Maximum revision attempts before bypassing critic and forwarding
     *  to the verifier (which has its own revision loop). Default 1. */
    readonly maxRevisions?: number;
}

export function buildCriticNode(deps: CriticNodeDeps) {
    const maxRevisions = deps.maxRevisions ?? 1;
    return async (state: W2GraphStateType): Promise<Partial<W2GraphStateType>> => {
        const result = await deps.checker.check({
            answer: state.final_answer ?? '',
            citations: state.citations,
        });
        const prior = state.critic_result;
        const revisionAttempts = (prior?.revisionAttempts ?? 0) + (result.pass ? 0 : 1);
        const verdict: CriticVerdict = {
            pass: result.pass,
            failures: result.failures,
            revisionAttempts,
        };
        const update: Partial<W2GraphStateType> = { critic_result: verdict };
        // Cap revision attempts: if we've exceeded, the verifier still runs
        // (and may catch what the critic missed).
        if (!result.pass && revisionAttempts > maxRevisions) {
            // Force the verifier to handle it; mark the critic as
            // "exhausted" by leaving pass=false but capping attempts.
        }
        return update;
    };
}

/** Edge predicate for the critic. Returns the next node id. */
export function criticRoute(state: W2GraphStateType, maxRevisions = 1): 'answerer' | 'verifier' {
    const c = state.critic_result;
    if (!c) return 'verifier';
    if (c.pass) return 'verifier';
    if (c.revisionAttempts > maxRevisions) return 'verifier';
    return 'answerer';
}

/** Heuristic critic — deterministic, hits a few obvious failure modes
 *  without calling an LLM. Used in unit tests and as a fast pre-pass
 *  before the LLM-backed checker. */
export class HeuristicCriticChecker implements CriticChecker {
    async check({ answer, citations }: { answer: string; citations: ReadonlyArray<Citation> }) {
        const failures: Array<{ kind: 'uncited' | 'unsafe_action'; reason: string }> = [];
        // Unsafe-action keywords (start, stop, increase, decrease, change,
        // discontinue, hold, taper). Each requires a citation.
        const actionRegex = /\b(start|stop|increase|decrease|change|discontinue|hold|taper|titrate)\s+(?:the\s+)?[a-z][a-z0-9-]+/i;
        if (actionRegex.test(answer) && citations.length === 0) {
            failures.push({
                kind: 'unsafe_action',
                reason: 'response suggests a medication action without any supporting citation',
            });
        }
        // Numeric clinical claims without any citation. We tolerate
        // trailing punctuation (e.g. "7.4%.") rather than requiring a
        // strict word boundary after the unit.
        const numericClaim = /\b\d+(?:\.\d+)?\s*(?:mg|mcg|units|%|mmHg|mmol\/L|mg\/dL|ng\/mL)(?=$|[\s.,;:!?])/i;
        if (numericClaim.test(answer) && citations.length === 0) {
            failures.push({
                kind: 'uncited',
                reason: 'response contains a numeric clinical value without any supporting citation',
            });
        }
        return { pass: failures.length === 0, failures };
    }
}
