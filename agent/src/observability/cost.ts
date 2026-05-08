/**
 * Per-generation USD cost estimation. Closes W2 Spec Req 7
 * §"cost estimate" — every Langfuse generation observation carries
 * `metadata.cost_usd` so a grader sees step-level cost in the
 * waterfall, not just an end-of-trace total.
 *
 * Pricing source: Anthropic public pricing as of 2026-01 (see
 * W2_COSTS.md). Update the table when models change OR when
 * Anthropic's rates change. Unknown models fall back to 0 so a
 * future model added without a price update doesn't crash the
 * tracer — the gap shows up as a $0 line in Langfuse, which an
 * operator can grep for.
 *
 * @package   AgentForge
 */

interface ModelPrice {
    /** Dollars per million input tokens. */
    inputPerMillion: number;
    /** Dollars per million output tokens. */
    outputPerMillion: number;
    /** Dollars per million cache-read tokens (Anthropic prompt
     *  caching). Reads are billed at 0.1× the input rate. */
    cacheReadPerMillion: number;
    /** Dollars per million cache-creation tokens. Writes are billed
     *  at 1.25× the input rate. */
    cacheWritePerMillion: number;
}

const MODEL_PRICING: Record<string, ModelPrice> = {
    // Claude Haiku 4.5 (claude-haiku-4-5-20251001) — every production
    // model in agent/src/main.ts uses this. Cheapest tier with vision
    // + tool-use; production default for chat, briefing, judge,
    // extract.
    'claude-haiku-4-5-20251001': {
        inputPerMillion:       1.00,
        outputPerMillion:      5.00,
        cacheReadPerMillion:   0.10,
        cacheWritePerMillion:  1.25,
    },
    // Claude Sonnet 4.5 — kept for the case operators raise
    // ANTHROPIC_MODEL or EXTRACT_MODEL to a more capable tier.
    'claude-sonnet-4-5-20250929': {
        inputPerMillion:        3.00,
        outputPerMillion:      15.00,
        cacheReadPerMillion:    0.30,
        cacheWritePerMillion:   3.75,
    },
    // Claude Opus 4.5 — for completeness; not currently used in prod.
    'claude-opus-4-5-20251015': {
        inputPerMillion:       15.00,
        outputPerMillion:      75.00,
        cacheReadPerMillion:    1.50,
        cacheWritePerMillion:  18.75,
    },
};

/**
 * Compute the dollar cost of a single Anthropic generation given
 * token counts. Returns 0 for unknown models or zero-token calls;
 * never throws (the tracer must keep emitting generations even when
 * pricing data is stale).
 */
export function computeCostUsd(
    model: string,
    inputTokens: number,
    outputTokens: number,
    cacheReadTokens?: number,
    cacheWriteTokens?: number,
): number {
    const price = MODEL_PRICING[model];
    if (price === undefined) return 0;
    const fromInput  = (inputTokens  / 1_000_000) * price.inputPerMillion;
    const fromOutput = (outputTokens / 1_000_000) * price.outputPerMillion;
    const fromCacheR = ((cacheReadTokens  ?? 0) / 1_000_000) * price.cacheReadPerMillion;
    const fromCacheW = ((cacheWriteTokens ?? 0) / 1_000_000) * price.cacheWritePerMillion;
    return fromInput + fromOutput + fromCacheR + fromCacheW;
}
