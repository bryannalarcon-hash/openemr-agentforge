# W2 Cost & Latency Report

> **Companion:** [`W2_ARCHITECTURE.md`](./W2_ARCHITECTURE.md), [`COSTS.md`](./COSTS.md) (W1 baseline)
> **Method note:** Wave 5 ships the gate that makes per-turn cost measurable
> against fresh runs. Numbers below are projections from the W1 measured
> baseline + the W2 surface-area additions; live measurements happen in
> the deployment hand-off.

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
