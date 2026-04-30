/**
 * Anthropic-pricing table + USD computer. Prices are per million tokens
 * (USD). Numbers reflect the public Anthropic price list as of January
 * 2026 — kept here as constants so they can be swapped without touching
 * call-sites. Update via `addModelPricing()` at startup if a deployment
 * needs a different price (e.g. enterprise contract).
 *
 * @package   AgentForge
 */

export interface ModelPricing {
  readonly inputPerMTokensUsd: number;
  readonly outputPerMTokensUsd: number;
  readonly cacheReadPerMTokensUsd: number;
  readonly cacheWritePerMTokensUsd: number;
}

const HAIKU_4_5 = 'claude-haiku-4-5-20251001';
const SONNET_4_6 = 'claude-sonnet-4-6';

const pricing = new Map<string, ModelPricing>([
  [HAIKU_4_5, {
    inputPerMTokensUsd: 1.0,
    outputPerMTokensUsd: 5.0,
    cacheReadPerMTokensUsd: 0.1,
    cacheWritePerMTokensUsd: 1.25,
  }],
  [SONNET_4_6, {
    inputPerMTokensUsd: 3.0,
    outputPerMTokensUsd: 15.0,
    cacheReadPerMTokensUsd: 0.3,
    cacheWritePerMTokensUsd: 3.75,
  }],
]);

export const DEFAULT_JUDGE_MODEL = HAIKU_4_5;

export function addModelPricing(model: string, p: ModelPricing): void {
  pricing.set(model, p);
}

export function getModelPricing(model: string): ModelPricing | null {
  return pricing.get(model) ?? null;
}

export interface CostInputs {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

export function computeCostUsd(inputs: CostInputs): number {
  const p = pricing.get(inputs.model);
  if (!p) return 0;
  const million = 1_000_000;
  const cacheRead = inputs.cacheReadTokens ?? 0;
  const cacheWrite = inputs.cacheWriteTokens ?? 0;
  return (
    (inputs.inputTokens * p.inputPerMTokensUsd +
      inputs.outputTokens * p.outputPerMTokensUsd +
      cacheRead * p.cacheReadPerMTokensUsd +
      cacheWrite * p.cacheWritePerMTokensUsd) /
    million
  );
}
