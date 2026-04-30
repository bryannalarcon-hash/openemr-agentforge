/**
 * Public barrel for the eval harness. Subsystems import judging utilities,
 * runner, and reporters from `@agent/eval` so they don't reach into our
 * internal file layout.
 *
 * @package   AgentForge
 */

export {
  type EvalCase,
  type EvalBudget,
  type JudgeKind,
  EvalCaseValidationError,
  loadCases,
  parseEvalCaseFile,
  validateEvalCase,
} from './case.ts';

export {
  type JudgeFn,
  type JudgeOutcome,
  type LlmJudgePromptBuilder,
  customJudge,
  judgeForKind,
  llmJudge,
  shapeMatchJudge,
  stringEqualJudge,
} from './judge-fns.ts';

export {
  type JudgeLlmConfig,
  HaikuJudgeLlm,
} from './judge.ts';

export {
  type CostInputs,
  type ModelPricing,
  DEFAULT_JUDGE_MODEL,
  addModelPricing,
  computeCostUsd,
  getModelPricing,
} from './cost.ts';

export {
  type CaseResult,
  type EvalReport,
  type EvalRunner,
  type ExecuteFn,
  type ExecuteResult,
  type JudgeSelector,
  type RunnerOptions,
  CancelledError,
  DefaultEvalRunner,
  judgeSelector,
} from './runner.ts';

export {
  reportToConsole,
  reportToJson,
  reportToJUnit,
  reportToMarkdown,
} from './reporter.ts';

export { attachCaseToTrace } from './tracing.ts';

export { runCli, type CliOptions, type CliRegistration } from './cli.ts';
