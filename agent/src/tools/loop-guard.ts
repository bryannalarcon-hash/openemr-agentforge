/**
 * LoopGuard — termination governance for the LLM tool-use loop.
 *
 * Implements the stop-condition table from ARCHITECTURE.md §4.11. The guard
 * is observed once per tool-call round and returns either `null` (continue)
 * or a `Stop` reason that the loop runner uses to either inject a soft
 * `tool_result` (`repetition_soft`) or terminate the loop (`iteration_cap`,
 * `tool_error_budget`, `repetition_hard`, `cycle`).
 *
 * Hashing uses sha256(toolName + canonicalJSON(args)) so semantically equal
 * argument shapes (e.g. {a:1,b:2} vs {b:2,a:1}) collide. Object keys are
 * sorted recursively at every depth before serialization.
 *
 * @package   AgentForge
 */

import { createHash } from 'node:crypto';

export const MAX_TOOL_ROUNDS = 6;
export const MAX_TOOL_ERRORS = 3;

export type StopKind =
    | 'iteration_cap'
    | 'tool_error_budget'
    | 'repetition_soft'
    | 'repetition_hard'
    | 'cycle';

export interface Stop {
    readonly kind: StopKind;
    readonly hash?: string;
}

/**
 * Recursively sort object keys so semantically equivalent argument shapes
 * hash identically. Arrays preserve order (their ordering is meaningful).
 *
 * Note: this is for *hashing*, not transport — the canonical form is fed
 * straight into sha256, so we do not need to handle BigInt / Symbol /
 * functions (the tool-call surface is JSON, by contract).
 */
export function canonicalJSON(value: unknown): string {
    return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map(canonicalize);
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const out: Record<string, unknown> = {};
    for (const k of keys) {
        out[k] = canonicalize(obj[k]);
    }
    return out;
}

export function hashCall(toolName: string, args: unknown): string {
    return createHash('sha256').update(toolName + canonicalJSON(args)).digest('hex');
}

export class LoopGuard {
    private readonly callHashes: Map<string, number> = new Map();
    private readonly recentCalls: string[] = [];
    private toolErrors = 0;
    private rounds = 0;

    /**
     * Observe a single tool round and decide whether the loop should
     * continue, soft-warn, or terminate. The order of checks matches the
     * priority table in ARCHITECTURE.md §4.11.
     */
    observe(toolName: string, args: unknown, errored: boolean): Stop | null {
        this.rounds += 1;
        if (this.rounds > MAX_TOOL_ROUNDS) {
            return { kind: 'iteration_cap' };
        }

        if (errored) {
            this.toolErrors += 1;
            if (this.toolErrors > MAX_TOOL_ERRORS) {
                return { kind: 'tool_error_budget' };
            }
        }

        const hash = hashCall(toolName, args);
        const seen = (this.callHashes.get(hash) ?? 0) + 1;
        this.callHashes.set(hash, seen);

        // Track this call in the recent-window before the repetition checks
        // so cycle detection can see ABAB even when the second AB triggers
        // a soft-repetition warning.
        this.recentCalls.push(hash);
        if (this.recentCalls.length > 4) {
            this.recentCalls.shift();
        }

        // Cycle takes priority over soft repetition: if we're in an ABAB
        // pattern with same args each time, both readings on the 4th call
        // are true (cycle + soft), and the cycle reading is the more useful
        // diagnostic for the loop runner.
        if (
            this.recentCalls.length === 4 &&
            this.recentCalls[0] === this.recentCalls[2] &&
            this.recentCalls[1] === this.recentCalls[3] &&
            this.recentCalls[0] !== this.recentCalls[1]
        ) {
            return { kind: 'cycle' };
        }

        if (seen === 2) {
            return { kind: 'repetition_soft', hash };
        }
        if (seen >= 3) {
            return { kind: 'repetition_hard', hash };
        }

        return null;
    }

    get currentRounds(): number {
        return this.rounds;
    }

    get currentToolErrors(): number {
        return this.toolErrors;
    }
}
