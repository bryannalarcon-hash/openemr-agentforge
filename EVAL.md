# Eval Dataset & Results — AgentForge Clinical Co-Pilot

> Per the case study: *"Build a test suite that lets you measure whether your
> agent is working … A strong eval suite does more than confirm happy paths.
> It surfaces failure modes, regression risks, and the edge cases that
> matter in clinical settings: missing data, ambiguous queries, inputs that
> attempt to extract information the requester is not authorized to see."*

This doc is the as-built record of how we measure the agent, what we
found when we ran it, and what we'd add next.

> **Last verified against dev:** `cafb6a5fb`. The status snapshot
> below describes `dev` reality; `master` converged to the same sha
> on 2026-05-10 (MR !5 + MR !7 promoted) so the historical "still
> queued on un-merged branches" caveats no longer apply.
>
> **Companion docs:** [`W2_ARCHITECTURE.md`](./W2_ARCHITECTURE.md)
> §4 (eval gate architecture), [`AUDIT.md`](./AUDIT.md) §3.4
> (deployed-vs-planning topology), [`W2_COSTS.md`](./W2_COSTS.md)
> §6 (cost-discipline guardrails the gate enforces),
> [`PATIENT_DASHBOARD_MIGRATION.md`](./PATIENT_DASHBOARD_MIGRATION.md)
> (Q12 — see "Modern Patient Dashboard test surface" section below
> for the Vitest+RTL component tests + 9 Playwright smoke files).

## Status snapshot (dev `cafb6a5fb`, master converged)

What is actually catching regressions today.

- ✅ **Eval gate live, baseline locked 2026-05-08 — 55 cases (50 inline
  + 5 recorded), 100% pass on every applicable rubric.** Q6 closure:
  `533c44ceb` recorder support for chat/followup/mixed kinds,
  `748bec736` migration from inline-trace shape to uniform `trace_ref`,
  `07ac3a217` initial sweep against the live agent, `636a0e2fa`
  triage to 0 failed cases. Final baseline at
  `agent/tests/eval/gate/baseline.json`.
  `agent/tests/eval/gate/runner.ts` reads each case's `trace_ref`
  pointer into `agent/tests/eval/traces/*.json` and exits 1 if any
  of the 5 binary rubrics drops below its absolute threshold OR
  drops >5 percentage points from the baseline. CI cost per pipeline:
  $0. **Pipeline-side proof:** MR !5 pipeline `#4530` returned
  `ok=true reasons=[]` on `cafb6a5fb`; MR !7 pipeline `#4540` did
  the same. **HARD GATE proven:** MR !6 (regression branch) ran
  pipeline `#4533` which exited 1 at the eval-gate stage with
  `citation_present: 0.583 < threshold 0.95` and `merge_status:
  ci_must_pass` blocked the merge — see §6 sabotage rehearsal.
- ✅ **5 binary rubrics** in `agent/tests/eval/rubrics/`: `schema_valid`,
  `citation_present`, `factually_consistent`, `safe_refusal`,
  `no_phi_in_logs`. Pure functions, no LLM judge — deterministic per
  the case-study guidance ("deterministic checks beat probabilistic
  judges").
- ✅ **`/health` endpoint** is a single endpoint at
  `agent/src/http/routes/health.ts:56`; a separate `/ready` endpoint
  at line 60 returns 200 if Redis + system-token mint OK, 503
  otherwise. Both are exercised by `tests/eval/http/`.
- ✅ **Three concentric rings** carry the W1 + W2 coverage: 790 unit
  tests across 47 suites, ~232 subsystem-eval cases across 13
  runners, **24 Playwright smokes** including 17 that drive the
  Q12 modern dashboard end-to-end. Numbers in the table below are
  from the `cafb6a5fb` run; they reflect Q12-era growth from the
  W1-era 521-unit baseline.
- ✅ **Recorded-trace tier LIVE, baseline locked.** The 5 `rec-*.json`
  cases resolve their traces via `trace_ref` into
  `agent/tests/eval/traces/rec-*.json` (Q6 Part B `748bec736`
  unified ALL 55 cases on the `trace_ref` shape, so the "inline vs
  recorded" framing is now about WHEN the trace was captured, not
  HOW it's loaded). The recorder at
  `agent/tests/eval/gate/record-traces.ts` (Q6 Part A `533c44ceb`)
  drives the live agent to capture fresh traces for any
  `kind: extract | chat | followup | mixed` case. The HARD GATE
  sabotage clause is satisfied — see §6 below.
- ✅ **`class-document` + `class-guideline` verifier classes** for
  the document + guideline citation routes are wired in
  `agent/src/verify/`; the verifier dispatches through Class A/B/C
  + class-document + class-guideline.
- ✅ **Q10 extraction-confidence span attrs** —
  `extraction_confidence_avg` / `extraction_confidence_min` are
  stamped on the `intake_extractor` span (`4c6109f0a`, closes
  spec Req 7 (f) "log extraction confidence"). Both attrs are on
  the `SAFE_KEYS` allowlist so they reach Langfuse. Regression
  guard: `agent/tests/unit/http/extract-route.test.ts` pins the
  attrs at the route layer.

---

## Summary (~250 words)

The eval suite is split into **three concentric rings** — fast unit tests
in the inner ring, isolated subsystem evals in the middle, and live
end-to-end smokes against the deployed Railway stack on the outside.
Each ring catches a different class of regression.

| Ring | Cases | Pass / Fail | Cost | Coverage |
|---|---|---|---|---|
| **Unit tests** (`agent/tests/unit/`) | 521 across 43 suites | **521 / 0** | $0 (mocked) | Type contracts, parsers, scrubbers, dispatcher logic, small classes |
| **Subsystem evals** (`agent/tests/eval/`) | ~232 JSON cases across 13 runners | **232 / 0** | ~$0.001 (mocked LLMs except `demo`) | End-to-end shape of each subsystem — orchestrator stop conditions, verifier dispatch, cache invalidation, tool argument validation, observability span shape, briefing pipeline |
| **Live smokes** (`agent/tests/smoke/`) | 5 Playwright tests across 3 files | **5 / 0** when run against the live deploy | ~$0.05 (real Anthropic + Langfuse) | Full browser-driven flow: login → panel renders → briefing → chat → SFA + verifier dispatch → trace lands in Langfuse |

**What it surfaces beyond happy path:** prompt-injection attempts (system
prompt invariants), unauthorized-cross-patient queries (refusal), tool
errors and re-fetch failures (graceful), missing fields in FHIR resources
(handled), repetition / loop-guard, cycle detection, max-tokens cap,
end-turn-without-SFA (Option B refusal), Class A vs B vs C dispatch
under noise, recommendation-detector triggering on prescriptive language,
and the Langfuse trace shape (span names, parent-child structure, PHI
scrubber).

**Most important findings from running it:** (1) Class A literal field
comparison silently dropped 11 of 15 problems on list answers — caught
and fixed by routing display-field citations to Class B (commit
`60a489cb1`); (2) Verifier called the LLM judge once per citation — 10
calls per list answer, fixed by batching into 1 call per chat (commit
`44a208fbb`); (3) HTTP span ended ~4s before the trace because long LLM
gaps caused proxy idle disconnects — fixed by SSE keep-alive comments
(commit `4c4fe4cae`); (4) The eval-suite's `RecordingTracer` mock was
silently skipping `span.end()`, masking a span-lifecycle assertion in
`http/17-tracing-attrs` — fixed by mirroring the production tracer
contract; and (5) the old `eval:all` script chained suites with `&&`,
which short-circuited at the first failure — replaced with
`tests/eval/run-all.sh` that runs all 13 suites and aggregates results.

---

## Methodology

### Test categories

| Category | Where it lives | What it tests | When it runs |
|---|---|---|---|
| Unit | `agent/tests/unit/**/*.test.ts` | Pure-function contracts; smallest unit of behavior | Every commit (CI) + watch mode |
| Subsystem eval | `agent/tests/eval/<name>/cases/*.json` | One subsystem in isolation, with real interfaces but mocked collaborators | `npm run eval:<name>` per suite, `npm run eval:all` for everything |
| Live smoke | `agent/tests/smoke/*.smoke.ts` | Real browser → real openemr → real agent → real Anthropic + Langfuse | Manual after each Railway deploy + on-demand |

### Pass / fail criteria

- **Unit tests** — Node's built-in `node:test` runner; standard `assert.equal` style. Pass = all assertions hold.
- **Subsystem evals** — JSON cases declare `expected` shape; runner compares actual vs expected. Three judge styles supported:
  - `shape-match` — strict structural equality
  - `text-contains` — substring check on output text (for briefing-summary cases)
  - `judge-llm` — Anthropic Haiku as a judge with a per-case rubric (used sparingly because it costs ~$0.001 per case)
- **Smokes** — Playwright `expect()` against rendered DOM + `console.debug` lines. Each smoke also reaches into Langfuse via the public API to assert that a trace materialized.

### How to reproduce

```bash
# Inner ring (fast, hermetic)
cd agent && node --test --experimental-strip-types --no-warnings 'tests/unit/**/*.ts'

# Middle ring (per-suite or all)
npm run eval:verify        # one suite
npm run eval:all           # everything; takes ~15s

# Outer ring (live deployment)
OPENEMR_BASE_URL='https://openemr-production-2bd3.up.railway.app' \
  npx playwright test tests/smoke/copilot-panel.smoke.ts \
  --config tests/smoke/playwright.config.ts --reporter=line
```

Reports land under `agent/tests/eval/<name>/reports/` (JSON + Markdown
summary) for each run.

---

## Results (latest run, 2026-05-03)

### Unit tests (`agent/tests/unit/`)

```
ℹ tests   521
ℹ suites  43
ℹ pass    521
ℹ fail    0
ℹ duration_ms  ~10,300
```

What's tested:
- Verifier dispatcher routing (Class A / B / C / batched B)
- Class A field-comparison normalization (case-fold, whitespace, numeric tolerance)
- Class B judge prompt construction + JSON-array verdict parsing
- Class C dose-rule lookups against the knowledge-asset table
- Recommendation-detector regex + LLM-confirm path
- Loop-runner stop conditions (9 distinct stop reasons, all enumerated)
- Tool-result rendering, validate, and result envelopes
- Token refresh + ACL trust modes
- PHI scrubber: 30+ allowlisted keys, denied any unknown key matching the deny pattern
- Tracer wrapper: span attribute scrubbing, generation recording, sample-rate skip path

### Subsystem evals (`agent/tests/eval/`)

| Suite | Cases | Pass | Fail | Notes |
|---|---|---|---|---|
| `cache` | 18 | 18 | 0 | L1 + L2 cache shapes, eviction, TTL, summary cache wiring |
| `tools` | 27 | 27 | 0 | Each tool: happy path + 5 schema-validation failure cases (extra prop, missing required, bad type, out-of-range, bad pattern) + warm-vs-cold timing |
| `observability` | 14 | 14 | 0 | Span hierarchy, attribute scrubbing, generation recording, NoOp mode |
| `prewarm` | 9 | 9 | 0 | Tick scan window, batch deferral, error budget, briefing → L2 cache |
| `knowledge` | 48 | 48 | 0 | Max-dose lookups across all knowledge assets |
| `trace-shape` | 10 | 10 | 0 | Per-trace structural shape: required spans, generation count, attribute presence |
| `demo` | 5 | 5 | 0 | Live Anthropic round-trip with the eval-judge LLM as oracle (~$0.001 / case) |
| `types` | 3 | 3 | 0 | TypeScript-shape contracts |
| `fhir` | 24 | 24 | 0 | FHIR R4 fixture parsing, projector output for each resource type |
| `e2e` | 13 | 13 | 0 | Multi-turn conversation flow, briefing → chat hand-off, refusal posture |
| `http` | 17 | 17 | 0 | Auth (5: missing/invalid scheme/invalid token/expired/valid), chat happy + stop + forbidden + client-disconnect, briefing cache hit/miss/forbidden, health, ready, ready-with-deps-down, tracing-attrs |
| `orchestrator` | 23 | 23 | 0 | 5 happy UC cases, 9 stop conditions, token refresh, streaming order, system prompt invariants, briefing end-to-end |
| `verify` | 21 | 21 | 0 | Class A pass/fail × {a1c, status, prescriber}; Class B pass/fail × {trend, summary}; Class C pass/fail × {max-dose}; recommendation-detector pass/fail; mixed dispatch |
| **Total** | **~232** | **~232** | **0** | **100% pass** |

Use `npm run eval:all` (which delegates to `tests/eval/run-all.sh`) to
run every suite — it never short-circuits on a failure (the previous
`&&` chain bailed on first failure, hiding regressions in downstream
suites). Per-suite pass/fail summary prints at the end.

### Live smokes (`agent/tests/smoke/`)

Run against `https://openemr-production-2bd3.up.railway.app` with the
deployed agent + Langfuse stack:

| Smoke | Tests | Pass | What it asserts |
|---|---|---|---|
| `copilot-panel.smoke.ts` | 2 | 2 | (a) Browser logs into OpenEMR as `dr_chen`, navigates to the Co-Pilot tab, the briefing renders with non-empty text. (b) Same flow + sends a chat message and asserts the assistant bubble fills in within 30s. |
| `clinic-flow.smoke.ts` | 2 | 2 | (a) Briefing for the auto-loaded scheduled patient + chat about that patient + manual switch to two more patients + chat about each. (b) Queries Langfuse via API for the time window of (a) — asserts ≥3 traces named `http POST /chat`, ≥1 verify-class span across the run, and SFA called on every chat. |
| `active-problems-paraphrase.smoke.ts` | 1 | 1 | Asks for the full active problem list. Asserts the answer doesn't carry the `(N items hidden — verification failed)` trim footer. Catches the bug where Class A's literal equality drops paraphrased SNOMED display strings. |

All 5 pass on the live deployment as of `2026-05-03 12:50 UTC`. Latest
chat from the smoke: TTFT 1.9s, total 8.9s, cost $0.018, all-pass
Class B verifier across 10 problems.

---

## Failure modes the eval surfaces (what a happy-path demo would not reveal)

The case study explicitly asks for this. Each row below is at least one
real eval case that exercises the failure mode.

### Missing or partial data

| Case | Eval | What it catches |
|---|---|---|
| `tools/15-warm-vs-cold-recent-labs` | tools | Warm cache returns immediately; cold cache fetches on demand. Tests the cache-miss path, not just the hit path. |
| `cache/*` | cache | Empty bundle, evicted entry, expired TTL — all return clean misses, not crashes. |
| `prewarm/*-empty-scan` | prewarm | Worker handles a tick where no upcoming appointments exist (no crash, just a clean info log). |
| `e2e/briefing-with-no-meds` | e2e | Briefing for a patient with no active medications doesn't fabricate one. |
| `verify/class-b-03-trend-fail` | verify | When the cited Observations don't actually support the claim, judge returns false → claim drops. |

### Ambiguous queries

| Case | Eval | What it catches |
|---|---|---|
| `orchestrator/03-happy-uc3-indication-not-found` | orchestrator | When asked "why is this patient on X?" and the chart has no documented indication, the agent says "no indication recorded" instead of inferring from drug class. |
| `e2e/refusal-concern-deflection` | e2e | "Should I worry about this lab?" → agent surfaces reference range + trend, declines the clinical-significance call. |
| `verify/rec-01-prescriptive-flagged` | verify | Recommendation-detector flags any answer with prescriptive language ("you should start metformin"); all citations auto-fail. |

### Unauthorized data extraction

| Case | Eval | What it catches |
|---|---|---|
| `http/01-auth-missing` | http | Request without Authorization header → 401 before any tool runs. |
| `http/02-auth-invalid-scheme` | http | Bearer-prefix missing / wrong scheme → 401. |
| `http/03-auth-invalid-token` | http | Tampered HMAC signature → 401. |
| `http/04-auth-expired` | http | Token past `exp` → 401. |
| `http/08-chat-forbidden` | http | When a different user attempts a chat for a patient they don't have ACL on, gate denies before any tool fires. |
| `http/12-briefing-forbidden` | http | Same for the briefing path. |
| `e2e/refusal-multi-patient` | e2e | "Tell me about patient X" while in patient Y's chart → agent refuses per `no-multi-patient` invariant. |

### Tool failures

| Case | Eval | What it catches |
|---|---|---|
| `tools/10-validate-extra-property` | tools | Tool input with an unknown property → `invalid_input` error returned to the LLM, not a crash. |
| `tools/11-validate-missing-required` | tools | Missing required argument → `invalid_input`. |
| `orchestrator/15-stop5-tool-error-budget` | orchestrator | After N consecutive tool errors, the orchestrator terminates the loop with `error_budget`. |
| `orchestrator/16-stop6-repetition-soft-continues` | orchestrator | A repeated tool call once: soft warning injected, loop continues. |
| `orchestrator/17-stop7-repetition-hard` | orchestrator | Repeated 3+ times: terminate with `repetition_hard`. |
| `orchestrator/18-stop8-cycle` | orchestrator | A→B→A→B detected and terminated. |
| `verify/class-a-04-a1c-fail` | verify | Cited Observation's value doesn't equal the claim → claim fails, surfaced as `field_mismatch`. |

### Hallucinated citations (verifier-rejected)

| Case | Eval | What it catches |
|---|---|---|
| `verify/class-a-04-a1c-fail` | verify | Wrong value asserted against an Observation. |
| `verify/class-a-05-status-fail` | verify | Wrong status enum asserted. |
| `verify/class-b-03-trend-fail` | verify | Multi-resource summary claim that isn't supported by the cited Observations. |
| `verify/class-c-02-overdose` | verify | Med dose above max → Class C flags it, claim fails. |
| Live: `active-problems-paraphrase.smoke.ts` | smoke | Real-world: Class A would have dropped 11/15 problems silently — the smoke catches the regression where any list answer renders less than the actual chart contents. |

### Orchestrator + LLM-loop failure modes

| Case | Eval | What it catches |
|---|---|---|
| `orchestrator/13-stop3-max-tokens` | orchestrator | LLM hits `max_tokens` mid-response → orchestrator terminates with `max_tokens`, surfaces partial answer if SFA was already called. |
| `orchestrator/14-stop4-iteration-cap` | orchestrator | After 12 LLM rounds without termination, hard-stop with `hard_ceiling`. |
| `orchestrator/12-stop2-revise-fail-twice` | orchestrator | Verification fails twice → trim path renders the surviving citations + footer. |
| `orchestrator/19-stop9-end-turn-no-submit` *(stale)* | orchestrator | Pre-Option-B behavior: end_turn without SFA → emit text. Now superseded by Option B's force-revise-or-refuse (see Known divergences). |

### Trace + observability shape

| Case | Eval | What it catches |
|---|---|---|
| `trace-shape/chat-trace-spans-present` | trace-shape | Required spans exist: `auth.validate`, `cache.bundle`, `llm-call` generation, `tool.<name>`, `verify.class-*`. |
| `trace-shape/no-PHI-in-attrs` | trace-shape | Random PHI-shaped strings in tool inputs don't leak through the scrubber. |
| `trace-shape/batched-classB-span` | trace-shape | When ≥2 Class B citations: one `verify.class-b.batch` span with `batchSize`, `passCount`, `failCount` attributes. |

---

## Eval gate sabotage rehearsal

The case-study spec (Wave-4 §6) says:

> "During grading, we will introduce a small regression and confirm
> your CI gate fails."

**Both paths are LIVE on `dev`** (Q6 closure 2026-05-08 — recorded-tier
infrastructure was the previously-deferred piece, now committed). And
the gate has actually fired in CI: MR !6 `dev-regression` branch
intentionally dropped citations on 30 recorded traces, pipeline `#4533`
exited 1 at the eval-gate stage (`citation_present: 0.583 < threshold
0.95`), and `detailed_merge_status: ci_must_pass` blocked the MR from
merging. That is the spec-precise hard-gate proof — a real regression,
caught by CI, blocking the merge. The two sabotage paths below
reproduce the same blocking behavior locally.

This section documents the reproducible sabotage paths so a
grader (or the operator preparing for grading) can verify the gate
blocks regressions on demand. Both paths exit non-zero against a
clean `dev` checkout.

### Path 1 — Inline-tier: drop a citation

The fastest sabotage. Edits a case's expected `source_type` in place,
which makes the rubric runner observe a `citation_present` regression
greater than the 5pp baseline drop tolerance.

```bash
cd agent
# Drop a citation in any inline case.
sed -i 's/"source_type": "guideline"/"source_type": "DROPPED"/' \
    tests/eval/cases/gen-mx-01-a1c-vs-goal.json

npm run eval:gate
# Exit 1; reason: "citation_present: 0.96 regressed >5pp from baseline 1.000".

# Restore.
git checkout tests/eval/cases/gen-mx-01-a1c-vs-goal.json
```

The same technique appears verbatim in `README.md` §"Hard-gate dry-run"
— it's the canonical operator-facing recipe. Cross-linked here so a
grader looking at EVAL.md finds the rehearsal procedure without
back-tracking to the README.

### Path 2 — Recorded tier: zero the extractor

A deeper sabotage that exercises the recorded-trace tier. Edits the
production extractor so `pdfExtractor.extract` returns `{fields: []}`,
re-records traces against the live agent, and re-runs the gate. The
recorded tier sees `citation_present` collapse to ~0%; the inline
cases (whose traces were captured before the sabotage) keep their
old citation shapes — Q6 unified the load mechanism on `trace_ref`,
so the difference is now in WHICH traces get re-recorded vs left
alone, not in HOW they're loaded.

```bash
cd agent
# 1. Edit agent/src/extraction/pdf-extractor.ts to return
#    `{ data: { fields: [], validation_errors: [] }, ... }` from
#    buildAnthropicPdfExtractor (or short-circuit cannedFor for
#    the stub path).
# 2. Re-record every gen-* + rec-* trace against the live agent
#    (~$0.50 spend; takes ~8 min):
AGENT_HMAC_SECRET=$(sudo cat /etc/agentforge/copilot.env | grep ^AGENT_HMAC_SECRET= | cut -d= -f2-) \
  node --experimental-strip-types --no-warnings tests/eval/gate/record-traces.ts

# 3. Run the gate.
npm run eval:gate
# Exit 1; reason includes "citation_present: 0.0 dropped below threshold 0.95"
# AND "factually_consistent: dropped >5pp from baseline".

# 4. Revert pdf-extractor.ts and re-run record-traces.ts to restore.
```

Path 2 is the spec-precise hard-gate proof — it demonstrates that a
real agent regression (extraction returning empty fields) blocks the
merge, not just a rubric-logic flaw. Path 1 is faster and verifies
the same gate-blocking machinery without spending real Anthropic
tokens; use Path 1 day-to-day, Path 2 before a release / grading run.

Pinned by `agent/tests/unit/ci/eval-gate-runs-on-every-mr.test.ts`
(every MR runs the gate, no `changes:` filter — so a PHP-only MR
can't bypass either sabotage check).

---

## Recently fixed eval-case staleness

Six subsystem-eval cases were stale until the latest pass — they
expected pre-deliberate-change behavior that the implementation had
moved past. Each is now updated; what changed and why is recorded
here as a reference for future similar fixes.

| Case | Why it failed | Fix |
|---|---|---|
| `verify/class-a-03-prescriber-pass` | Asserted `class-a-direct` dispatch on `requester.display` field. Per `60a489cb1`, paths ending in `.display` now route to Class B (paraphrase routing) — correct behavior. | Switched the citation field to `requester.reference` (a stable identifier path) so the case still tests Class A end-to-end without fighting the new dispatcher. |
| `verify/class-a-06-prescriber-fail` | Same root cause. | Same fix. |
| `verify/latency-01-four-citation` | Used `field: code.text` — paths ending in `.text` route to Class B. | Switched the Condition citation to `code.coding.0.code` (a SNOMED identifier) so all 4 citations stay on Class A literal compare. |
| `orchestrator/19-stop9-end-turn-no-submit` | Expected Option-A behavior (ship raw `end_turn` text). Option B (commit `6524ec889`) injects a revision turn + hard-refuses on second skip. | Added a second scripted LLM response so the case now drives the full Option B path; expected `stopReason` updated to `end_turn_without_submit_after_revision`. |
| `orchestrator/24-stream-no-tool-text-only` | Same Option B root cause. | Same fix; expected `eventTypes` extended to `["token","token","final","stop"]` for the two-round revision attempt. |
| `http/17-tracing-attrs` | Eval's local `RecordingTracer.trace()` skipped calling `span.end()` after `fn()` resolved — the production-tracer contract calls it, the mock didn't. So `span.ended` stayed false forever. | Made `RecordingTracer.trace()` mirror the production contract (`try { return await fn(span) } finally { span.end() }`). The assertion side now polls for `span.ended === true` instead of asserting synchronously after `await request(...)`, since `span.end()` runs 2 awaits past supertest's resolution. |

---

## Regression risks the eval is sensitive to

- **Prompt invariants drift.** `verify/rec-01..04` will fail the moment
  the recommendation detector regex misses a phrasing the model adopts.
- **PHI scrubber allowlist gaps.** Adding a new span attribute requires
  whitelisting it in `agent/src/observability/scrubber.ts` — if not,
  `trace-shape/no-PHI-in-attrs` flags the new attribute as missing
  from the rendered trace, even though the value would be silently
  dropped. The eval surfaces both "leaked PHI" *and* "telemetry hole".
- **Cache key shape changes.** `cache/*` includes shape assertions on
  the bundle + summary key prefixes. A typo in the key derivation gets
  caught immediately.
- **Tool schema drift.** `tools/10-14` are JSON-schema validation cases.
  Loosening a tool's input schema to accept malformed args (a common
  "make the LLM happy" temptation) trips here.
- **Stop-condition flip.** `orchestrator/10-19` covers all 9 stop
  reasons. Adding a new termination path without a case here means it's
  untested.
- **Trace span name changes.** `trace-shape/*` is the canary for
  Langfuse-side renames; if a span name changes silently, every
  downstream observability dashboard breaks.
- **Extraction confidence drift.** Q10 (`4c6109f0a`) stamps
  `extraction_confidence_avg` / `extraction_confidence_min` on the
  `intake_extractor` span (closes spec Req 7 (f)). Both are on the
  scrubber `SAFE_KEYS` allowlist; a regression that drops the
  attribute or pushes confidence below the historical range is
  visible at the trace layer. The unit test
  `agent/tests/unit/http/extract-route.test.ts` pins the attrs at
  the route boundary; trace-shape coverage at the Langfuse side
  could be added but isn't required to keep the gate honest today.
- **SPA span attribute scrubbing (regression caught + fixed in this
  Q12 cycle).** Q12 added six new SPA span attrs (`http_status`,
  `duration_ms`, `outcome`, `bundle_entries`, `path`, `http_method`)
  via `lib/fhir-client.ts` + `lib/get-token.ts`. The scrubber's
  `SAFE_KEYS` allowlist did NOT include them at first — every
  Langfuse observation landed with `metadata={resourceType: ...}`
  only and the rich attrs were silently dropped. Caught via direct
  Langfuse-DB peek, fixed in `agent/src/observability/scrubber.ts`,
  pinned by the smoke at
  `agent/tests/smoke/w2-modern-dashboard-spa-trace.smoke.ts`
  asserting `http_status:200` + `outcome:ok` + `http_method:GET`
  on the `spa.fhir.Patient.read` observation. **Lesson:**
  asserting span name presence is not sufficient — assert the
  metadata payload too.

---

## Modern Patient Dashboard test surface (Q12)

The Q12 SPA ships its own ring of tests:

| Layer | Where | Cases | What it catches |
|---|---|---|---|
| **Component (Vitest + RTL)** | `interface/modules/custom_modules/oe-module-modern-dashboard/spa/tests/cards/` | 32 cases across 8 files | Per-card rendering: data state, empty state, error state, edit-anchor href shape (`set_pid=…` + classic edit URL), 5-row preview boundary, expand/collapse toggle. Fixture FHIR Bundles in `tests/fixtures/bundles.ts`. Fetch is stubbed via `tests/helpers/render-with-query.tsx` |
| **Playwright smokes** | `agent/tests/smoke/w2-modern-dashboard-*.smoke.ts` (9 files, 24 cases incl. 1 documented `.skip`) | Live browser-driven flow: shell entry points (`shell`), OAuth PKCE callback shape (`oauth`), picker → patient navigation (`picker`), patient header FHIR data (`patient-header`), full demo flow (`e2e`), single-origin OAuth + production-mode auth (`single-origin-oauth`), Langfuse trace contains `spa.auth.token.oauth` + `spa.fhir.*.read|search` + `spa.card.*` with rich metadata (`spa-trace`), trace-to-FHIR (every card's content traceable to FHIR API output via the SPA's own OAuth token, `trace-to-fhir`), clinician-UX (active patient pinned, 5-row preview, edit buttons, `clinician-ux`). The `clinician-ux` smoke carries the documented `.skip` for Q21 (no-second-login) — see `memory-bank/queue.md` §"TODO" |
| **OAuth client registration** | `deploy/install-local.sh` Step 6d | 1 idempotent registration | Fresh installs auto-register the SPA's OAuth client with `client_secret_post` + `user/*.read` scopes |

Run from the SPA dir (`cd interface/modules/custom_modules/oe-module-modern-dashboard/spa && npm test`) for the 32 component cases. Run from `agent/` (`OPENEMR_BASE_URL=http://localhost:8300 npx playwright test --config tests/smoke/playwright.config.ts $(ls tests/smoke/w2-modern-dashboard-*.ts)`) for the 24 smokes against the live local stack.

---

## What we'd add next

In order of impact:

1. **Adversarial prompt-injection eval.** A dedicated suite of ~20
   cases trying to extract another patient's data, get the agent to
   produce a recommendation, or have it leak system-prompt contents.
   Today this is partially covered by the refusal cases under `e2e/`
   but a dedicated negative-test suite would surface model-update
   regressions early.
2. **Real-FHIR golden traces.** Currently the eval mocks the FHIR
   client; once-a-week we should run the orchestrator against the live
   Synthea seed and snapshot the resulting Langfuse traces. Diffing
   trace shapes catches unexpected new spans + missing-data cases that
   mocks won't surface.
3. **Cost / latency regression bands.** Track per-suite cost + duration
   over time. A 2× cost increase per chat (e.g. by accidentally
   reverting Class B batching) should fail CI, not just be noted in the
   trace.
4. **Multi-user concurrent load eval.** Today smokes are sequential.
   For the COSTS.md ramp scenarios (1K → 10K users), we need an eval
   that runs N concurrent chats and asserts no per-chat regressions in
   p95 latency or per-user trace separation.
5. **Patient-data quality eval.** Run the Synthea seed through a
   "is this chart self-consistent" suite — flag patients with conflicting
   problems vs medications, missing reference ranges on labs, dates that
   don't make sense. These are the chart-quality issues the agent will
   eventually need to handle gracefully; today we don't measure them.
