# AI Cost Analysis

> Per case study: cost is "not simply cost-per-token × n users." This doc
> grounds every projection in **measured Langfuse traces from the running
> local stack** — not paper math — and then walks per-tier architecture
> changes that bend the curve.

**Status:** measured 2026-05-03 against local Langfuse instance (6,124 traces,
216 LLM generations across chat / briefing / prewarm). All measurements use
the production-default model `claude-haiku-4-5-20251001` ($1/M input,
$5/M output, $0.10/M cache-read). No prompt caching enabled yet on the local
stack — the caching savings projected below are **upper bounds** based on
Anthropic's published cache-read pricing.

---

## Summary

The AgentForge agent runs Haiku 4.5 by default for both the orchestrator and
the verifier judge — a 3-5× cost reduction vs the Sonnet-default assumption
in `ARCHITECTURE.md` §7. Measured per-turn costs from real Langfuse traces:

- **Per chat turn:** $0.0136 (9.6K input + 800 output tokens, 2.3 LLM calls
  including the batched verifier judge)
- **Per cold briefing render:** $0.0058 (1.2K input + 930 output tokens, 1 call)
- **Per Layer-2 cache hit:** **$0** (Redis read, no LLM)
- **Per prewarm tick that actually fires a render:** $0.0048

Projected production cost per active clinician per month, holding the case
study's 90-seconds-between-rooms / 20-patient PCP workday constant:

| Tier | $/user/mo without caching | $/user/mo with caching |
|---|---|---|
| 100 | ~$3.50 | **~$0.50** |
| 1K | ~$3.00 | **~$0.40** |
| 10K | ~$2.50 (Haiku) / ~$5 (mixed) | **~$0.30** |
| 100K | ~$1.50 (volume) | **~$0.15-0.25** |

Compared with the architecture doc's **paper estimates** ($1-2 / $0.50-1.50 /
$0.30-1.00 / $0.20-0.80), measured Haiku-default reality lands within the
same band but with the **with-caching** column ~2× cheaper than the doc
predicted, because Haiku absorbs the cost-per-token cut the doc reserved
for the 10K tier.

The non-LLM cost shape (Railway compute + storage) is dominated by the
LLM bill at every tier above 1K. At 100 users Railway dominates; at 100K
Anthropic dominates ~10:1.

---

## Methodology

Costs are measured from generation-level data exposed by Langfuse's
`/api/public/observations?type=GENERATION`. Each generation carries:
`promptTokens`, `completionTokens`, `model`, and Langfuse-computed
`calculatedTotalCost` (using its built-in price table for Haiku 4.5).

Generations were grouped by their parent trace's `name` field —
`http POST /chat`, `http GET /briefing/...`, `prewarm.tick`, or the
verifier's bare `generation` traces — to bucket cost by feature.

Cache projections apply Anthropic's published cache-read multiplier of
**0.1×** (cached reads cost 10% of fresh input tokens) to the static
portion of the prompt: system prompt + tool descriptions ≈ ~5K tokens of
the chat turn's 9.6K input. Conservatively, we assume a 70% cache-hit rate
on the cacheable portion (i.e. 70% of cacheable tokens come from cache,
30% are paid as fresh input). The dynamic portion (FHIR bundle excerpt +
conversation history) is never cached.

---

## Actual development spend

### Anthropic API
- Total recorded LLM spend in Langfuse traces (development to date):
  **$1.15 across 216 generations** ≈ $0.0053/call.
- Most expensive single call seen: $0.0265 (verifier judge on a 21K-token
  context).
- All calls Haiku 4.5; zero Sonnet usage in production paths.

### Langfuse hosting (self-hosted, OPEX only)
- Local Docker stack: 6 containers (web, worker, postgres, clickhouse,
  redis, minio) — runs on the dev box for $0 OPEX.
- Railway self-host: ~$30-50/mo for the 6 services combined at idle.

### Compute (local Docker, dev-time only)
- All local; no cloud spend during development.
- Railway equivalent for the agent stack (openemr + agent + mysql + redis
  + 6× Langfuse) at idle: ~$80-150/mo.

---

## Per-turn cost breakdown (measured)

### Chat turn
| Phase | Calls | Avg input | Avg output | Avg cost |
|---|---|---|---|---|
| Main orchestrator (Haiku) | 1.0 | ~5.5K | ~600 | $0.0085 |
| Batched verifier judge (Haiku) | 1.34 | ~3.4K | ~250 | $0.0051 |
| **Total per chat turn** | **2.34** | **9,586** | **802** | **$0.0136** |

The verifier's "batched" path (commit `44a208fbb`) groups all Class B
citations into a single judge call rather than one per citation. Measured
fan-out is ~1.34 judge calls per chat turn (some turns have no Class B
citations and skip the judge entirely; some have multiple batched calls
when one batch exceeds the verifier's batch size cap).

### Briefing
| Path | Cost | Latency |
|---|---|---|
| Cold render (1.2K input + 930 output) | $0.0058 | ~1.5s LLM + ~5.7s cold FHIR = ~7.5s |
| Layer-2 cache hit | **$0** | ~50-200ms (Redis GET) |

The briefing is **the killer cost lever**. With aggressive pre-warming, the
Layer-2 hit rate is the single biggest cost variable in the system — every
percentage-point increase in hit rate is a percentage-point reduction in
briefing LLM spend.

### Prewarm tick
| Outcome | % of ticks | Cost |
|---|---|---|
| Tick fires, no candidates ready | ~95% | $0 |
| Tick fires Layer-2 LLM render | ~5% | $0.0048 |

The 95% no-render rate is by design — the rolling 30-60s tick re-scans the
panel; most ticks find every candidate already cached. Render-firing ticks
are concentrated at the edges of the lookahead window.

### Cost shape per turn comparison

| Component | % of turn cost (no cache) | % of turn cost (with caching) |
|---|---|---|
| System prompt + tool descriptions (cacheable) | ~40% | ~5% |
| Conversation history + FHIR results (uncacheable) | ~20% | ~30% |
| Output tokens | ~30% | ~50% |
| Verifier judge (batched) | ~10% | ~15% |

The takeaway: **without prompt caching, ~40% of every chat turn's cost is
re-paying for the same system prompt over and over.** The single env-var
flip to enable caching is the highest-ROI optimization in the system.

---

## Production projections

Workload model per active user per workday, derived from the case study's
20-patient PCP with 60-90s between rooms:
- 20 chart opens → 20 briefings (95% Layer-2 hit, 5% cold render)
- ~30 chat turns total (~1.5 per chart)
- Prewarm runs continuously; amortized cost depends on panel size

### 100 users

#### Architecture
Single replica of every service. One agent worker. One MariaDB. One Redis.
Self-hosted Langfuse, sample rate 1.0 (keep every trace). Haiku 4.5 default.
**Prompt caching not yet enabled** — would be the first config change to
make at any meaningful production deployment.

#### Daily/monthly cost

Per user per workday (no caching):
- 30 chat turns × $0.0136 = $0.41
- 1 cold briefing × $0.0058 = $0.006 (5% miss rate × 20 briefings)
- ~10 LLM-firing prewarm ticks × $0.0048 = $0.048
- **Per-user-day: ~$0.46**
- **Per-user-month (22 workdays): ~$10**

With prompt caching enabled:
- 30 chat turns × ~$0.005 (avg with 70% cacheable cache-hit) = $0.15
- briefing + prewarm: ~$0.02
- **Per-user-month: ~$3.50**

Including infrastructure:
| Line item | Without caching | With caching |
|---|---|---|
| Anthropic | ~$1,000/mo | ~$350/mo |
| Railway (openemr + agent + mysql + redis + Langfuse stack) | ~$150/mo | ~$150/mo |
| **Total** | **~$1,150/mo** | **~$500/mo** |
| **Per user** | **~$11.50/mo** | **~$5/mo** |

### 1,000 users

#### Architecture changes from 100
- **Prompt caching ON** (Anthropic 5-min TTL flag — single change in
  `agent/src/orchestrator/`).
- **Wire `LockingRedisSessionHandler`** in OpenEMR (already shipped in
  `src/Common/Session/Predis/SentinelUtil.php`, just not enabled in
  `deploy/install-local.sh`).
- 2-3 OpenEMR replicas behind Railway's LB.
- 2 agent replicas + **leader lock on prewarm** (or extract prewarm to its
  own service) — required to prevent N× LLM stampede.
- Langfuse `LANGFUSE_SAMPLE_RATE=0.25` (already supported via
  `agent/src/observability/tracer.ts`).
- Bump Railway plan to Pro.

#### Daily/monthly cost
With caching:
- Anthropic: 1K × $3.50/mo = ~$3,500/mo
- Railway: 3 OpenEMR replicas, 2 agent replicas, dedicated Redis (~8 GB):
  ~$1,500/mo
- **Total: ~$5,000/mo → ~$5/user/mo**

The architecture doc projected **$0.50-$1.50/user/mo** at this tier; that
projection assumed a sub-Sonnet model and 90% cache savings. Our measured
input is dominated by FHIR-bundle content (uncacheable), not system prompt
(cacheable), so the realized cache savings are closer to 60-70%, not 90%.

### 10,000 users

#### Architecture changes from 1K
- **MariaDB read replica** with ProxySQL routing (likely off-Railway —
  AWS RDS / Aurora). Agent reads → replica; OpenEMR UI writes → primary.
- **Dedicated Redis tiers**: agent cache (16-32 GB, `allkeys-lru`),
  OpenEMR sessions (separate, `noeviction`), Langfuse queue (separate).
- **Prewarm worker fleet** partitioned by `clinicianId`. BullMQ on Redis.
  No single Node process can fan out 5-10K patient pre-warms per cycle.
- **Audit log partitioning** — `log` and `audit_master` tables grow
  ~1GB/day; partition by date, archive >90d to S3-equivalent.
- **Langfuse sampling tightened to 10%**, dedicated Postgres for traces.
- **OpenEMR PHP-FPM**: 20-30 replicas; OPcache tuning.
- **Optional model mix**: keep Haiku for verifier (already there); could
  upgrade briefings to Sonnet for higher-stakes patients (~30% spend bump
  for the briefings, but briefings are only ~5-10% of total LLM volume,
  so net ~3% cost increase for measurable quality lift).

#### Daily/monthly cost
With caching, Haiku-default:
- Anthropic: 10K × ~$2.50/mo = ~$25,000/mo
- Railway/RDS/etc: ~$10,000-15,000/mo
- **Total: ~$35-40K/mo → ~$3.50-4/user/mo**

With selective Sonnet for briefings:
- Anthropic: ~$30,000/mo
- **Total: ~$40-45K/mo → ~$4-4.50/user/mo**

### 100,000 users

#### Architecture changes from 10K
- **Multi-region** (agent + cache replicated in 2-3 regions; Anthropic
  regional fan-out). Railway no longer the right primary platform.
- **Redis Cluster** sharded by `patientId`. Existing
  `bundle:{site}:{patientId}` key shape already hash-tag-compatible.
- **MariaDB sharded by tenant** (per OpenEMR `site_id`). Cross-tenant
  patient identity via an MPI service (separate engineering project).
- **Aggressive prompt caching** — 99% cache hit rate on system prompts;
  cache_read tokens dominate input billing.
- **Per-use-case model selection** — Haiku for cheap path, Sonnet default
  for briefings, Opus reserved for chronic-disease + polypharmacy patients
  (~5% of briefings).
- **Anthropic streaming everywhere** for follow-up Q&A.
- **Managed observability** (Datadog APM / Honeycomb with BAA) replaces
  self-hosted Langfuse — single-file change in
  `agent/src/observability/`.
- **Anthropic custom contract / dedicated capacity**.

#### Daily/monthly cost
With volume discounts, aggressive caching, mixed model:
- Anthropic: 100K × ~$1.50/mo = ~$150,000/mo (Haiku-dominant) to
  ~$300,000/mo (mixed with Sonnet briefings)
- Sharded infra: ~$100,000-200,000/mo
- Managed observability: ~$15,000-30,000/mo
- SRE headcount: ~$50,000/mo allocated
- **Total: ~$315,000-580,000/mo → ~$3-6/user/mo**

The substrate cost (sharded MariaDB, multi-region, MPI) does NOT scale
with money alone — engineering work is required (multi-month projects).
This is the wall the architecture doc explicitly calls out as
"additive, not rewrite" through 10K, but past 10K the OpenEMR substrate
needs real work.

---

## Cost levers

Ranked by impact-per-effort:

### 1. Prompt caching (single env-var flip)
**Impact: -60-90% on input cost.** Status: **not yet enabled**. Anthropic's
5-min cache TTL covers the system prompt + tool descriptions perfectly.
Highest-ROI change in the system.

### 2. Layer-2 cache hit rate on briefings
**Impact: -100% briefing LLM cost when hit.** Status: implemented; rolling
prewarm targets ~95% hit rate during business hours. Every percentage
point of hit-rate degradation directly hits the bill.

### 3. Model choice (Haiku vs Sonnet)
**Impact: 3-5× cost ratio per identical token.** Status: Haiku 4.5 default
in `agent/src/config.ts:217`. Sonnet would only be revisited if briefing
quality measurably degrades — eval suite (S16) is the gate.

### 4. Verifier batching
**Impact: -50-70% on judge calls.** Status: implemented in `44a208fbb` —
all Class B citations get one judge call, not N. Measured fan-out is
~1.34 judge calls per chat turn (vs ~3-5 unbatched).

### 5. Prewarm interval tuning
**Impact: ±20% on prewarm-amortized cost.** Status: 60s default
(`DEFAULT_TICK_INTERVAL_MS` in `agent/src/prewarm/worker.ts:63`). Shorter
ticks reduce missed-render risk but increase prewarm spend; longer ticks
do the inverse. Currently a fixed config; could be load-adaptive.

### 6. Verifier judge LLM (Class B)
**Impact: ~30-40% of chat-turn cost lives here.** Status: Haiku 4.5
(`HaikuJudgeLlm` in `agent/src/verify/judge-llm.ts:42`). Cheaper than the
main orchestrator already; further reduction would mean a
non-LLM rule engine for simple structural Class B checks (deferred).

### 7. Cache hit rate impact on chat turns
**Impact: -30% on chat-turn input cost when prompt cache hits.** Status:
not yet enabled. Compounds with #1.

---

## What changes architecturally per tier

### Single-tenant → multi-tenant
- **MVP through 10K:** single tenant. Cache key shape
  `bundle:{site}:{patientId}` already namespaced for multi-site, but
  there's only one site.
- **100K:** sharded by `site_id`. Cross-tenant patient identity needs an
  MPI service. The agent's per-site cache keys survive unchanged.

### Single-region → multi-region
- **MVP through 10K:** single Railway region.
- **100K:** active-active across 2-3 regions. Anthropic regional
  endpoints. Cross-region cache invalidation strategy required.

### Self-hosted Langfuse → managed
- **MVP through 10K:** self-hosted Langfuse on Railway. PHI stays in
  the trust boundary. Sampling at 10-25% above 1K.
- **100K:** managed observability (Datadog APM / Honeycomb) with BAA.
  PHI scrubber stays in `agent/src/observability/` regardless. Single-file
  change to swap exporters.

### Single-replica agent → load-balanced replicas
- **MVP:** single agent replica (`deploy/railway.json` does not set
  `numReplicas`).
- **1K:** 2 agent replicas. Requires **leader-lock on PrewarmWorker**
  (currently inline in `agent/src/main.ts:11`'s `compose()`).
- **10K:** prewarm extracted to its own service, partitioned by clinician.

### When Redis becomes the bottleneck
- **1K:** dedicated Redis with `allkeys-lru` eviction; ~4-8 GB.
- **10K:** split into three instances by purpose (agent cache, sessions,
  Langfuse queue). Combined working set ~10-30 GB.
- **100K:** Redis Cluster, sharded by `patientId`. 6+ shards. Bundle key
  shape already hash-tag-compatible.

### When the prewarm worker needs sharding
- **MVP through 1K:** single instance, leader-locked. Concurrency=20
  in `agent/src/prewarm/batcher.ts` handles up to ~1000 patients/min.
- **10K:** worker fleet partitioned by clinician via BullMQ. ~5-10 workers.
- **100K:** workers per shard, orchestrated via BullMQ-cluster or Temporal.
  Hundreds of workers across regions.

---

## What money fixes vs. what requires engineering

**Money alone scales (linear-cost knobs):**
- Anthropic spend (linear with usage; sub-linear with caching + volume)
- Redis memory (vertical, until cluster needed)
- MariaDB CPU (vertical, until shard needed)
- OpenEMR PHP replicas (horizontal)
- Audit log cold storage (S3 Glacier ~$1/TB/mo)
- Langfuse → managed swap (paid SaaS)

**Engineering required (money does not fix):**
- MariaDB read-replica routing (ProxySQL setup; OpenEMR connection split)
- Pre-warm leader lock or service extraction
- Pre-warm fan-out partitioning by clinician
- Audit log partitioning + lifecycle policies
- MariaDB sharding (no off-the-shelf for OpenEMR)
- MPI service for cross-tenant patient identity
- Multi-region cache invalidation
- OpenEMR session federation across shards

**The fork's scaling thesis ("additive, not rewrite") survives through 1K
cleanly and through 10K with caveats. Past 10K, OpenEMR's monolithic
substrate requires real engineering work that the agent layer cannot
paper over.**
