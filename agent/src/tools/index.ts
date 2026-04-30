/**
 * Tool layer (S5) — barrel. Re-exports the 9 ToolHandler modules, the
 * ToolRegistry implementation, the LoopGuard, and the buildToolRegistry
 * factory. Consumers should import from this module rather than reaching
 * into individual tool files.
 *
 * @package   AgentForge
 */

export {
    LoopGuard,
    MAX_TOOL_ERRORS,
    MAX_TOOL_ROUNDS,
    canonicalJSON,
    hashCall,
    type Stop,
    type StopKind,
} from './loop-guard.ts';

export * as getActiveMedications from './get-active-medications.ts';
export * as getActiveProblems from './get-active-problems.ts';
export * as getAllergies from './get-allergies.ts';
export * as getPatientSummary from './get-patient-summary.ts';
export {
    buildSubmitFinalAnswer,
    definition as submitFinalAnswerDefinition,
    type SubmitFinalAnswerDeps,
} from './submit-final-answer.ts';

export {
    InMemoryToolRegistry,
    buildToolRegistry,
    type BuildToolRegistryDeps,
} from './registry.ts';

export * as getEncounterNote from './get-encounter-note.ts';
export * as getLabTrend from './get-lab-trend.ts';
export * as getRecentEncounters from './get-recent-encounters.ts';
export * as getRecentLabs from './get-recent-labs.ts';
