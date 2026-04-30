/**
 * @agent/orchestrator (S9) — public barrel.
 *
 * The Orchestrator implementation drives the LLM tool-use loop, owns the
 * 9 stop conditions from ARCHITECTURE.md §4.11, dispatches tools through
 * `ToolRegistry`, runs verification inline through `submit_final_answer`,
 * and persists turn-by-turn state through `ConversationStore`.
 *
 * @package   AgentForge
 */

export { buildSystemPrompt, REFUSAL_INVARIANTS } from './system-prompt.ts';
export type { SystemPromptInputs } from './system-prompt.ts';
export { buildSummaryCard } from './context-builder.ts';
export type { SummaryCardOptions } from './context-builder.ts';
export { runLoop } from './loop-runner.ts';
export type { LoopRunnerInputs, LoopRunnerOptions } from './loop-runner.ts';
export { renderBriefing } from './briefing.ts';
export type { BriefingDeps, BriefingInputs } from './briefing.ts';
export { refreshOn401, makeTokenSwapper } from './refresh-token.ts';
export type { TokenRefreshHooks } from './refresh-token.ts';
export {
  buildOrchestrator,
  DefaultOrchestrator,
} from './agent.ts';
export type {
  AppointmentContext,
  AppointmentContextResolver,
  OrchestratorDeps,
  OrchestratorOptions,
} from './agent.ts';
