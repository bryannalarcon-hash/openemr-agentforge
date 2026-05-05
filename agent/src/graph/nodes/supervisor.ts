/**
 * Supervisor node — decides which worker to dispatch (or ANSWERER if it
 * has enough context to answer).
 *
 * Uses a small Haiku 4.5 call with a tight system prompt; outputs JSON:
 *   { worker: 'intake_extractor' | 'evidence_retriever' | 'answerer',
 *     reason: string }
 *
 * The decider is dependency-injected so tests can supply a stub instead
 * of hitting the real LLM (cost discipline + hermetic tests).
 *
 * @package   AgentForge
 */

import type { SupervisorWorker, W2GraphStateType } from '../state.ts';

export interface SupervisorDecision {
    worker: SupervisorWorker;
    reason: string;
}

export interface SupervisorDecider {
    decide(state: W2GraphStateType): Promise<SupervisorDecision>;
}

const SYSTEM_PROMPT = `You are the supervisor of a clinical co-pilot agent for a primary care physician.
Decide which worker should run NEXT given the current conversation state.

Workers:
  - intake_extractor   : run when the user's most recent turn references an
                          uploaded document (lab PDF, intake form, medication
                          list) AND we have not yet extracted it (no entry in
                          state.last_extraction).
  - evidence_retriever : run when the answer needs a clinical guideline
                          (statin thresholds, A1c targets, BP goals, screening
                          intervals, immunization schedule) AND we have not
                          yet retrieved evidence (no entry in state.last_evidence).
  - answerer           : run when we have enough context (FHIR + extractions +
                          retrieved evidence) to compose a grounded answer.

Output STRICTLY valid JSON: {"worker": "...", "reason": "<one short sentence>"}`;

export interface BuildSupervisorNodeDeps {
    readonly decider: SupervisorDecider;
}

export function buildSupervisorNode(deps: BuildSupervisorNodeDeps) {
    return async (state: W2GraphStateType): Promise<Partial<W2GraphStateType>> => {
        const decision = await deps.decider.decide(state);
        return {
            last_worker: decision.worker,
            routing_reason: decision.reason,
        };
    };
}

/** Static decider — always routes the same way. Used in unit tests. */
export class StaticSupervisorDecider implements SupervisorDecider {
    private readonly script: ReadonlyArray<SupervisorDecision>;
    private idx = 0;

    constructor(script: ReadonlyArray<SupervisorDecision>) {
        this.script = script;
    }

    async decide(_: W2GraphStateType): Promise<SupervisorDecision> {
        const next = this.script[this.idx] ?? this.script[this.script.length - 1];
        this.idx = Math.min(this.idx + 1, this.script.length - 1);
        return next ?? { worker: 'answerer', reason: 'fallback' };
    }
}

/**
 * Anthropic-backed decider. Uses ChatAnthropic via @langchain/anthropic so
 * the call is auto-traced by the @langfuse/langchain CallbackHandler.
 *
 * Model defaults to Haiku 4.5 (cheapest current Claude). Temperature 0.
 *
 * Caller wires the ChatAnthropic instance in main.ts (so the API key, base
 * URL, etc., are configured once).
 */
export interface ChatAnthropicLike {
    invoke(input: ReadonlyArray<{ role: string; content: string }>, options?: { signal?: AbortSignal }): Promise<{ content: string | Array<{ type: string; text?: string }> }>;
}

export class HaikuSupervisorDecider implements SupervisorDecider {
    private readonly chat: ChatAnthropicLike;

    constructor(chat: ChatAnthropicLike) {
        this.chat = chat;
    }

    async decide(state: W2GraphStateType): Promise<SupervisorDecision> {
        const lastUser = [...state.messages].reverse().find((m) => m.role === 'user');
        const facts = {
            user_message: lastUser?.content ?? '',
            has_extraction: !!state.last_extraction,
            has_evidence: !!state.last_evidence,
            citation_count: state.citations.length,
        };
        const messages = [
            { role: 'system' as const, content: SYSTEM_PROMPT },
            { role: 'user' as const, content: JSON.stringify(facts) },
        ];
        const out = await this.chat.invoke(messages);
        const text = typeof out.content === 'string'
            ? out.content
            : (out.content[0] && 'text' in out.content[0] ? (out.content[0] as { text?: string }).text ?? '' : '');
        return parseDecision(text);
    }
}

function parseDecision(text: string): SupervisorDecision {
    // The model's instructions say strict JSON; tolerate Markdown fences.
    const stripped = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    try {
        const parsed = JSON.parse(stripped) as { worker?: string; reason?: string };
        const worker = parsed.worker;
        if (worker === 'intake_extractor' || worker === 'evidence_retriever' || worker === 'answerer') {
            return { worker, reason: parsed.reason ?? '' };
        }
    } catch {
        // fall through to defensive default
    }
    // Defensive: if the model went off-script, route to answerer with the
    // raw output as the reason so the trace shows what happened.
    return { worker: 'answerer', reason: `parse_failure: ${text.slice(0, 120)}` };
}
