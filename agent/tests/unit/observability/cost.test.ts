/**
 * Spec Req 7 §"cost estimate" — every Langfuse generation observation
 * must carry a per-call USD cost so a grader can see step-level cost
 * in the Langfuse waterfall (not just an end-of-trace total).
 *
 * Today the W2_COSTS.md doc has the pricing math, but the trace data
 * itself doesn't carry per-generation cost. memory-bank/spec_audit.md
 * §"Req 7" flags this as a gap.
 *
 * Closure design:
 *   1. Pure helper `computeCostUsd(model, inputTokens, outputTokens,
 *      cacheReadTokens?, cacheWriteTokens?)` — testable in isolation,
 *      no Langfuse SDK dependency.
 *   2. Tracer's `_buildGenerationArgs` calls it to attach
 *      `metadata.cost_usd` to every generation observation.
 *
 * @package   AgentForge
 */

import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { computeCostUsd } from '../../../src/observability/cost.ts';

describe('computeCostUsd', () => {
    it('haiku 4.5 — input + output billed at $1/M and $5/M', () => {
        // 1M input + 1M output → $1 + $5 = $6.
        const cost = computeCostUsd('claude-haiku-4-5-20251001', 1_000_000, 1_000_000);
        assert.equal(cost, 6,
            'Haiku 4.5 @ 1M in + 1M out should bill $6 (1M × $1 + 1M × $5)');
    });

    it('haiku 4.5 — small realistic call yields a small fractional cost', () => {
        // A typical chat round (~3000 input, ~600 output) → $0.003 + $0.003 = $0.006.
        const cost = computeCostUsd('claude-haiku-4-5-20251001', 3000, 600);
        // Expect 0.006 with a small numeric tolerance for floating-point.
        assert.ok(Math.abs(cost - 0.006) < 1e-9,
            `expected ~0.006, got ${cost}`);
    });

    it('haiku 4.5 — cache reads billed at the cached input rate (cheaper than fresh input)', () => {
        // Anthropic prompt-caching: cache reads are billed at 0.1× the
        // input rate ($0.10/M for Haiku). Cache writes (creation) are
        // billed at 1.25× the input rate ($1.25/M).
        const cost = computeCostUsd(
            'claude-haiku-4-5-20251001',
            /* input    */ 0,
            /* output   */ 0,
            /* cacheRead */ 1_000_000,
        );
        assert.ok(Math.abs(cost - 0.10) < 1e-9,
            `cached-read 1M @ $0.10/M should be $0.10; got ${cost}`);
    });

    it('haiku 4.5 — cache writes billed at the creation premium', () => {
        const cost = computeCostUsd(
            'claude-haiku-4-5-20251001',
            /* input     */ 0,
            /* output    */ 0,
            /* cacheRead  */ 0,
            /* cacheWrite */ 1_000_000,
        );
        assert.ok(Math.abs(cost - 1.25) < 1e-9,
            `cache-write 1M @ $1.25/M should be $1.25; got ${cost}`);
    });

    it('unknown model — falls back to 0 (logged as gap, not crash)', () => {
        // A future model added without updating the price table should
        // not crash the tracer or break the trace; emit 0 so the
        // generation still records (the spec contract is "cost is
        // attached", not "every model is priced — that's an internal
        // operations issue).
        const cost = computeCostUsd('claude-future-99', 100, 50);
        assert.equal(cost, 0,
            'unknown model should fall back to 0 — explicit cap so the trace still records');
    });

    it('zero tokens — yields zero cost regardless of model', () => {
        // Sanity / no-cost path. A no-op generation (degraded fallback,
        // a stub call) emits 0/0 tokens — cost must be 0, not NaN.
        const cost = computeCostUsd('claude-haiku-4-5-20251001', 0, 0);
        assert.equal(cost, 0);
    });
});
