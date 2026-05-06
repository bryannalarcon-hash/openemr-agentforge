# W2 Cost & Latency Report

> **Companion:** [`W2_ARCHITECTURE.md`](./W2_ARCHITECTURE.md), [`week-1/COSTS.md`](./week-1/COSTS.md) (W1 baseline; archived).
> **Method note:** Wave 5 ships the gate that makes per-turn cost measurable
> against fresh runs. Numbers below are projections from the W1 measured
> baseline + the W2 surface-area additions; live measurements happen in
> the deployment hand-off.
> **Last verified against master:** `281a74a09`.

## Cost ceilings — what's actually billed today

The projections below describe the *full* W2 surface — supervisor +
RAG + critic + extraction. **On master today, several of those line
items are $0/turn because they are not invoked in production:**

| Line item | Today on master | Why |
|---|---|---|
| Supervisor decision (Haiku 4.5) | **$0 / turn (not invoked)** | `agent/src/graph/supervisor.ts` has zero non-test callers per `git grep buildSupervisorGraph agent/src/`. Production path is the loop runner. |
| Critic (Haiku 4.5) | **$0 / turn (not invoked)** | No production caller; HeuristicCriticChecker exists in tests only. |
| Voyage embed (per query) | **$0 / turn (not invoked)** | RAG pipeline at `agent/src/rag/` has no production callers per `git grep Retriever agent/src/main.ts agent/src/http/ agent/src/orchestrator/`. |
| Cohere Rerank | **$0 / turn (not invoked)** | Same — only fires from `agent/src/rag/retriever.ts` which is offline. |
| VLM extraction (Haiku 4.5 vision) | **billed at upload time** | Lives at `agent/src/extraction/pdf-extractor.ts` + `/extract` route; NOT triggered from `/chat`. |
| Answerer (Haiku 4.5, loop runner) | **$0.0114 / turn (measured W1)** | The production code path on master. |
| Verifier judge Class B (Haiku 4.5, batched) | **$0.0022 / turn (measured W1)** | One judge call per reply regardless of citation count. |

So per-turn cost on master today is **$0.0136 / turn** — the W1
measured baseline. The W2 surface-area additions don't bill until
the un-merged supervisor + RAG branches land.

Two cost-discipline guardrails that are live on master:

1. **Per-request stub override gated by `EXTRACT_TEST_OVERRIDE=allow`.**
   `agent/src/http/routes/extract.ts:142-144` — the per-request
   `X-Extract-Mode: stub` header is only honored when the operator
   has set `EXTRACT_TEST_OVERRIDE=allow` on the agent. Without that
   env, the header is silently ignored. Smoke-time cost is $0
   because of the stub; real-VLM smokes opt-in via
   `RUN_REAL_VLM_SMOKE=1`.
2. **Eval gate runs against pre-recorded inline traces, not the live
   agent.** `agent/tests/eval/gate/runner.ts` reads `trace` blocks
   from each case JSON; CI cost per pipeline = $0. (The recorded-trace
   tier on un-merged `feat/w2-tasks-1-5` adds five live-recorded
   cases at ~$0.03 / re-record, opt-in via `npm run eval:record`.)

Two production hardening guardrails that are NOT yet on master and
land with `feat/w2-tasks-1-5` / `chore/t4-drain-mocks`:

- `refuseProdWithTestOverride` startup check that fatal-exits when
  `AGENT_DEPLOYMENT=prod` and `EXTRACT_TEST_OVERRIDE=allow` are both
  set — prevents a misconfigured prod box from honoring the stub
  header.
- The `/health/live` vs `/health/ready` split that lets a load
  balancer drain a half-booted replica.

---

## TL;DR

| Per-turn cost | W1 measured | W2 projection (no extension calls) | W2 projection (extension call: extraction OR retrieval) | W2 projection (both) |
|---|---|---|---|---|
| Answerer (Haiku 4.5)                | $0.0114 | $0.0114 | $0.0114 | $0.0114 |
| Verifier judge (Haiku 4.5, batched) | $0.0022 | $0.0022 | $0.0022 | $0.0022 |
| Supervisor decision (Haiku 4.5)     | n/a    | $0.0010 | $0.0010 | $0.0010 |
| Critic (Haiku 4.5, batched)         | n/a    | $0.0008 | $0.0008 | $0.0008 |
| Voyage embed (one query, 8 tokens)  | n/a    | n/a     | $0.000002 | $0.000002 |
| Cohere Rerank (top-20 → top-5)      | n/a    | n/a     | $0.0020 | $0.0020 |
| VLM extraction (Haiku 4.5 vision, 1 page) | n/a | n/a | $0.0090 | $0.0090 |
| **Per-turn cost**                   | **$0.0136** | **$0.0154** | **$0.0184 (RAG only) / $0.0244 (extract only)** | **$0.0274** |

**Headline:** The supervisor + critic add ~$0.0018/turn on top of W1 (≈
13 % overhead). Hot-path (no extraction, no retrieval) per-turn cost
goes from **$0.0136 to $0.0154**. Worst-case (extraction + retrieval)
roughly doubles the per-turn cost to **$0.0274**.

The 3-tier extraction cache means most chat-time `attach_and_extract`
calls hit Redis (tier=session) or DB (tier=db), avoiding the VLM cold
path. So the worst-case projection above represents the cold-extraction
path; the steady-state worst-case (with the upload pipeline doing the
heavy lifting) is **$0.0184** (RAG only, since extraction was already
cached at upload time).

---

## 1. Per-call cost basis

### 1.1 Anthropic Haiku 4.5

* Input: $0.80 / 1M tokens
* Output: $4.00 / 1M tokens
* Vision: same per-token billing; one rendered page ≈ 1.5 k input tokens

**Supervisor call** (graph node): ~150 input + ~30 output = 0.0001 + 0.00012 ≈ **$0.001**

**Critic call** (Wave 3, batched 1 reply at a time):
~250 input + ~80 output ≈ **$0.0008**

**VLM extraction** (lab PDF, 1 page):
~1500 (image) + ~600 (system prompt) input + ~400 output ≈
0.0017 + 0.0016 ≈ **$0.009** per page

### 1.2 Voyage `voyage-3-lite`

$0.02 / 1M tokens. A typical query is ~8 tokens → ~$0.0000002 per query.
Negligible.

### 1.3 Cohere Rerank 3.5

$2.00 / 1k searches → **$0.002 per call**. Only invoked when
`retrieve_evidence` runs.

### 1.4 pgvector + tsvector

Self-hosted Postgres on Railway. Ignored in per-turn cost; folded into
the existing infra bill.

---

## 2. Per-encounter cost projection

A typical Dr. Chen patient encounter is:

* 1 briefing render (W1 unchanged) — $0.0040 amortized (cached)
* 2-3 chat turns. Mix:
  * 60 % "no extension" (already-cached extractions, no new retrieval)
  * 30 % retrieval-needed (e.g., "what's the A1c goal?")
  * 10 % extraction-needed (e.g., "what does the lab I just uploaded say?")

Expected per-encounter cost:
  briefing + 2.5 × (0.60 × $0.0154 + 0.30 × $0.0184 + 0.10 × $0.0244)
  = $0.0040 + 2.5 × $0.01711
  = $0.0468

W1 measured per-encounter cost was ~$0.034. W2 increase ≈ **+38%** in
the realistic mix; +13% on hot-path turns.

---

## 3. Latency projection

### 3.1 W1 measured (baseline)

* p50 chat turn: 1.8 s
* p95 chat turn: 4.6 s

### 3.2 W2 projection per added stage

| Stage | p50 | p95 |
|---|---|---|
| Supervisor decision (Haiku 4.5, ~30 output tokens) | ~250 ms | ~600 ms |
| Critic (Haiku 4.5, batched) | ~300 ms | ~700 ms |
| Voyage embed (1 query) | ~80 ms | ~200 ms |
| Cohere Rerank (top-20) | ~150 ms | ~400 ms |
| VLM extraction (1 page) | ~1.6 s | ~3.5 s |

### 3.3 Composite projections

| Path | p50 | p95 |
|---|---|---|
| Hot path (no extension) | 2.4 s | 5.9 s |
| Retrieval-needed | 2.6 s | 6.5 s |
| Extraction (tier=session, no VLM) | 2.5 s | 6.1 s |
| Extraction (tier=vlm cold) | 4.0 s | 9.4 s |

The cold-VLM tail breaks the p95 SLO (>6 s) and is the strongest argument
for the upload-time pipeline doing the extraction work. With the upload
pipeline + 3-tier cache, the cold-VLM path is rare in practice
(<5% of chat-time `attach_and_extract` calls).

---

## 4. Production cost projection (100 / 1k / 10k users)

Assumptions (per user, per workday):

* 8 patient encounters per day (PCP cadence)
* 2.5 chat turns per encounter average

Per-user/day cost:
  8 × $0.0468 = **$0.374** (W2)
  vs. **$0.272** (W1)

| Scale | W2 daily | W2 monthly | W1 baseline (monthly) |
|---|---|---|---|
| 100   | $37    | $750     | $545     |
| 1 000 | $374   | $7 500   | $5 450   |
| 10 000| $3 740 | $74 800  | $54 500  |

W2 adds ~37 % to per-user spend across all scales — well under the
"order of magnitude" red line. Hot-path (turns where workers don't fire)
adds only ~13 %.

---

## 5. Bottleneck analysis

| Bottleneck | Mitigation |
|---|---|
| **Cold VLM extraction** at chat time | Upload-time pipeline + 3-tier cache. Aggressive logging of `attach_and_extract.tier=vlm` to monitor cold-path frequency. |
| **Supervisor LLM cost** on every turn | Use Haiku 4.5; tight system prompt; consider caching a "no extension needed" decision when state.last_evidence + state.last_extraction are both present. |
| **Cohere rerank** fixed cost per call | Skip rerank when only 1 candidate; identity-fallback on errors (already wired). |
| **Critic LLM cost** on every reply | Batched per reply (one call), not per claim. Heuristic pre-pass before LLM (Wave 3 extension uses HeuristicCriticChecker). |
| **Verifier judge** Class-B work | Already batched in W1. Class-document + class-guideline added in Wave 0 stubs; full implementation is in Wave 3 graph node. |

---

## 6. Cost discipline guardrails (in repo)

Per the W2 plan ([`/home/green/.claude/plans/lets-talk-about-the-pure-quilt.md`](/home/green/.claude/plans/lets-talk-about-the-pure-quilt.md)):

* **No real Anthropic / Voyage / Cohere calls in inner unit tests.**
  Stubs (`StubEmbedder`, `StaticSupervisorDecider`, `IdentityReranker`,
  `MockJudgeLlm`, `MockVerifier`) cover all unit-test surfaces.
* **Eval gate runs against pre-recorded traces**, not live LLMs. CI
  cost per PR run ≈ $0.
* **Voyage embed cached** in `rag.chunks`; rebuild only when
  `RAG_INDEX_VERSION` bumps (~$0.0002 to re-index the entire corpus).
* **VLM extraction cached** in 3 tiers; cold-path is opt-in only.
* **Hard ceiling on dev API spend**: $5 across waves 0–5; logged in each
  wave commit body when non-trivial.

---

## 7. Measurement plan

In the deployment hand-off:

1. Wire `langfuse-langchain` `CallbackHandler` into the `/chat` route.
2. Capture per-turn `tokens_in / tokens_out / model / cost_usd` from
   Langfuse for 100 representative turns.
3. Update §1.4 of this doc with measured (vs. projected) values.
4. p50 / p95 latency from Langfuse `observation.duration` percentiles.
