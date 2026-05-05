/**
 * ToolRegistry — name-to-handler lookup with stable iteration order.
 *
 * The registry is constructed once per worker via `buildToolRegistry`;
 * every request obtains the same instance. The factory wires all 9 tools
 * (8 retrieval + the submit_final_answer terminator) with the
 * dependencies they need (FhirClient, KnowledgeAssets, Verifier,
 * JudgeLlm).
 *
 * The PatientContextLoader is *not* injected here — bundles are loaded by
 * the orchestrator (S9) and passed in via ToolContext, not by the tools
 * themselves. This keeps the tool layer's dependency surface minimal and
 * matches the "context is passed, not pulled" pattern from §4.11.
 *
 * @package   AgentForge
 */

import type { FhirClient } from '../types/fhir-client.ts';
import type { KnowledgeAssets } from '../types/knowledge.ts';
import type { ToolDefinition, ToolHandler, ToolRegistry } from '../types/tools.ts';
import type { JudgeLlm, Verifier } from '../types/verify.ts';

import { handler as getActiveMedications } from './get-active-medications.ts';
import { handler as getActiveProblems } from './get-active-problems.ts';
import { handler as getAllergies } from './get-allergies.ts';
import { handler as getEncounterNote } from './get-encounter-note.ts';
import { handler as getLabTrend } from './get-lab-trend.ts';
import { handler as getPatientSummary } from './get-patient-summary.ts';
import { handler as getRecentEncounters } from './get-recent-encounters.ts';
import { handler as getRecentLabs } from './get-recent-labs.ts';
import { buildSubmitFinalAnswer } from './submit-final-answer.ts';

export interface BuildToolRegistryDeps {
    /** Cold-path FHIR client (S3). The 7 retrieval tools that may need a
     *  cold path receive it via ctx.fhir at call time; passing it here is
     *  reserved for future variants that bind FHIR at construction. */
    readonly fhir?: FhirClient;
    /** Knowledge assets (S2). Same pass-through note as `fhir`. */
    readonly knowledge?: KnowledgeAssets;
    /** Verifier (S6) — required by the submit_final_answer terminator. */
    readonly verifier: Verifier;
    /** Judge LLM (Haiku) — required by the verifier for class-B claims. */
    readonly judgeLlm: JudgeLlm;
    /**
     * W2 extension: additional tool handlers to register alongside the W1
     * core 9. Used to inject `attach_and_extract` and `retrieve_evidence`
     * (the LangGraph intake-extractor / evidence-retriever workers) at
     * boot without re-touching this factory each time a new tool lands.
     *
     * Names must not collide with the W1 core 9 (factory throws on dup).
     */
    readonly extraTools?: ReadonlyArray<ToolHandler>;
}

export class InMemoryToolRegistry implements ToolRegistry {
    private readonly handlers: Map<string, ToolHandler>;

    constructor(handlers: ReadonlyArray<ToolHandler>) {
        this.handlers = new Map();
        for (const h of handlers) {
            if (this.handlers.has(h.definition.name)) {
                throw new Error(`Duplicate tool registered: ${h.definition.name}`);
            }
            this.handlers.set(h.definition.name, h);
        }
    }

    list(): ToolDefinition[] {
        return Array.from(this.handlers.values()).map((h) => h.definition);
    }

    get(name: string): ToolHandler | undefined {
        return this.handlers.get(name);
    }

    has(name: string): boolean {
        return this.handlers.has(name);
    }
}

/**
 * Construct the registry with all 9 tools wired.
 *
 * Note on `fhir` and `knowledge`: the 7 retrieval tools receive these via
 * `ToolContext` at call time (the orchestrator builds the context from
 * the request's bundle + token). They are accepted in deps for symmetry
 * and so a future eager-binding mode is non-breaking; today they are
 * untouched by this factory.
 */
export function buildToolRegistry(deps: BuildToolRegistryDeps): ToolRegistry {
    void deps.fhir;
    void deps.knowledge;
    const submitFinalAnswer = buildSubmitFinalAnswer({
        verifier: deps.verifier,
        judgeLlm: deps.judgeLlm,
    });
    const core: ReadonlyArray<ToolHandler> = [
        getPatientSummary,
        getActiveProblems,
        getActiveMedications,
        getAllergies,
        getRecentLabs,
        getRecentEncounters,
        getLabTrend,
        getEncounterNote,
        submitFinalAnswer,
    ];
    const extras = deps.extraTools ?? [];
    return new InMemoryToolRegistry([...core, ...extras]);
}
