# Handoff 5 — accept_db lab_pdf shipped; intake/medlist + supervisor + stub-hardening pending

_Written 2026-05-05 by previous Claude instance._
_User hint: "Task 3 complete: accept_db lab_pdf writes procedure_order/report/result with W2_PROVENANCE marker; intake_form/medication_list scoped follow-ups"._

## Current task

Tasks 1–3 of the five-task code-review punch list are done. The chart
update path now works for lab_pdf end-to-end: clicking "Accept (write
to chart)" inserts a procedure_order, procedure_report, and one
procedure_result per extracted field, with the citation triple
(source_doc_id + bbox + quote_or_value) recorded as a
`W2_PROVENANCE:<json>` marker in the `comments` column. intake_form
and medication_list return `not_implemented` so the UI surfaces a
toast instead of silently no-op'ing. Tasks 4 (supervisor wire-or-
retract) and 5 (stub-extractor hardening) remain.

## Progress so far

- [x] **Task 1: OAuth client_credentials** — repointed `OAUTH_SYSTEM_CLIENT_ID`
      at the registered SBS client. /chat now returns real chart data.
      HANDOFF_3.
- [x] **Task 2: recorded-trace eval gate** — 5 `rec-*` cases driven
      through live /extract; sabotage proof verified the recorded
      tier is load-bearing and the inline tier is not. HANDOFF_4.
- [x] **Task 3: accept_db lab_pdf** — full procedure_*/provenance
      chain. New smoke at `tests/smoke/w2-accept-db.smoke.ts` (2
      tests) covers happy path + intake_form not_implemented contract.
      MariaDB reserved-word gotcha fixed (range/date/result
      backtick-quoted).
- [ ] **Task 4: supervisor graph wire-or-retract** — verified by grep:
      0 non-test callers (`agent/src/graph/supervisor.ts` has only
      its own definitions + 2 test files referencing it). User
      pre-authorized "all of it"; pick A (wire) or B (retract doc)
      based on the implementation's readiness. Recommendation: open
      `agent/src/graph/supervisor.ts` first and audit gaps.
- [ ] **Task 5: stub-extractor hardening** — production startup check,
      WARN log per stub fire, `tier='stub'` in response, UI banner.
      install-local.sh writes `NODE_ENV=production` for local boxes;
      gating must accommodate dev (suggested: `AGENT_DEPLOYMENT=prod`
      separate from `NODE_ENV`).
- [ ] **Task 6 (out of original scope, follow-up):** intake_form +
      medication_list accept_db writers. Pattern is set by
      `accept_db.php`; each new doc-type adds a `w2_accept_db_<type>`
      function and a dispatch arm.

## Where to pick up

Task 4 — investigate `agent/src/graph/supervisor.ts` and decide
A (wire) or B (retract).

```bash
git checkout feat/w2-tasks-1-5
git log --oneline -5     # top: 7f2d617aa accept_db lab_pdf

# 1. Sanity check the previous tasks still work.
curl -sk -o /dev/null -w "agent=%{http_code}\n" http://localhost:3000/health
( set -a; eval "$(sudo -n cat /etc/agentforge/copilot.env)"; set +a; cd agent; npm run eval:gate )
# Expect: ok: true, 55 cases, exit 0

# 2. Audit the supervisor graph implementation.
wc -l agent/src/graph/supervisor.ts agent/src/graph/*.ts
grep -nE "function|export" agent/src/graph/supervisor.ts | head
# Critic node + 2 workers (intake_extractor, evidence_retriever) per the
# spec. The handoff trace shape is in agent/tests/unit/graph/trace-shape.test.ts.

# 3a. Option A — wire. In agent/src/main.ts compose path,
#     instantiate buildSupervisorGraph(...) and route /chat through it
#     when W2_SUPERVISOR_GRAPH=enabled. Worker spans
#     (`graph.worker.intake_extractor`, etc.) must be visible in
#     Langfuse so the PRD's "logged handoffs" clause is satisfied.
#     Add ONE end-to-end test: hit /chat with attached doc, assert
#     trace tree contains a `graph.supervisor` span and ≥ 1
#     `graph.worker.*` child.
#
# 3b. Option B — retract. Rewrite W2_ARCHITECTURE.md §3-5 to say the
#     loop runner is the production path with the supervisor graph as
#     parallel scaffold. Mark `status: scaffold-only`.
#
# Pick based on the audit: if the graph compiles + has all worker
# nodes implemented, A is achievable in a session; if it's stub-laden,
# B is honest.
```

## Relevant files

| Path | Why it matters |
|------|----------------|
| `interface/.../public/accept_db.php` | NEW. `w2_accept_db_dispatch()` + `w2_accept_db_lab_pdf()`. Provenance marker = `W2_PROVENANCE:<json>` in `comments`. |
| `interface/.../public/review.php:67-94` | Submit handler dispatches to `w2_accept_db_dispatch` when action=accept_db. |
| `interface/.../public/w2-test-cleanup.php` | Now also reaps procedure_order/report/result rows tied to deleted docs. Reused by smoke for cross-check. |
| `agent/tests/smoke/w2-accept-db.smoke.ts` | NEW. 2 tests: lab_pdf full path + intake_form not_implemented contract. |
| `agent/src/graph/supervisor.ts` | **Task 4 starts here.** 0 non-test callers; W2_ARCHITECTURE.md §3-5 claims it's wired. |
| `agent/src/main.ts:~195` | Production composition still uses `buildOrchestrator` (loop runner); supervisor never instantiated. |
| `agent/src/extraction/pdf-extractor.ts` | Task 5 stub variant lives here; gate at `agent/src/http/routes/extract.ts`. |
| `interface/.../public/review/review.js:~290` | Where Task 5's "(test fixture data — not a real extraction)" banner attaches. |
| `agent/tests/eval/gate/record-traces.ts` | Task 2 recorder; reuse the HMAC + buildTextPdf primitives if Task 4 needs a graph-trace recorded case. |

## Repo map

- `agent/` — Node.js TypeScript service. Run `node --experimental-strip-types --no-warnings src/main.ts` after sourcing the env file.
- `agent/src/graph/` — supervisor.ts + worker scaffolds. **Production is loop-runner; graph is offline.**
- `agent/src/orchestrator/` — chat loop runner (production path).
- `agent/src/extraction/pdf-extractor.ts` — VLM extractor; sabotage in this file is what the recorded eval tier catches.
- `agent/tests/eval/gate/` — runner.ts, types.ts, record-traces.ts, baseline.json. `--inline-only` / `--recorded-only` filters.
- `agent/tests/eval/cases/` — `gen-*` (inline) + `rec-*` (recorded).
- `agent/tests/eval/traces/` — committed recorded traces.
- `interface/modules/custom_modules/oe-module-clinical-copilot/public/` — panel, review, upload, agent_bridge, accept_db.
- `src/Services/` — OpenEMR PSR-4 services (still untouched: ProcedureService et al — accept_db.php uses raw sqlStatementThrowException; could be migrated to services later).

## Reading map (other MD files)

- `CLAUDE.md` — OpenEMR coding standards + dev workflow. **Read first.**
- `HANDOFF_4.md` — recorded-trace eval tier shipped (Task 2).
- `HANDOFF_3.md` — OAuth client_credentials fix (Task 1).
- `HANDOFF_2.md` — multi-format extraction; misdiagnosed OAuth (HANDOFF_3 corrects).
- `HANDOFF_1.md` — earliest W2 milestone; "Open questions" still authoritative on intake_form/medication_list accept_db follow-ups.
- `W2_ARCHITECTURE.md` — **read with skepticism.** §3-5 supervisor claim is not true at runtime; Task 4 fixes this.
- `EVAL.md` — eval design narrative; pre-dates the recorded tier.
- `planning.md` — local-only running log of bugs (gitignored).

## Workflow expectations

- **Auto mode is on.** User pre-authorized all destructive actions for
  Tasks 1–5 and asked for one check-in after Task 5.
- **Master is protected — push to a feature branch + open MR.** Active
  branch: `feat/w2-tasks-1-5`. Stack subsequent task commits on it;
  one MR at the end. MR URL printed by GitLab on first push:
  `https://labs.gauntletai.com/bryannalarcon/penemr-agentforge/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fw2-tasks-1-5`.
- **Tests must mimic UX** — Playwright in real browser. Default smoke
  uses `EXTRACT_TEST_OVERRIDE=allow` + `X-Extract-Mode: stub`.
  Real-VLM smokes gated on `RUN_REAL_VLM_SMOKE=1`.
- **Each task gets its own NEW HANDOFF_<n>.md** via `/handoff`.
  Never overwrite or modify HANDOFF_1/2/3/4.
- **Verify-don't-trust:** any "shipped" claim must be verifiable with
  `git grep` finding a non-test caller.
- **PHI:** never log raw document text or extracted fields. Logs go
  through the existing scrubber.
- **eval:record requires a running agent + AGENT_HMAC_SECRET in env.**
  Re-record after any change that affects /extract output and commit
  the traces.

## Git state

- Branch: `feat/w2-tasks-1-5`
- Last commit: `7f2d617aa feat(w2): accept_db lab_pdf writes procedure_order/report/result with provenance`
- Modified: none
- Untracked: `HANDOFF_1.md`, `HANDOFF_2.md`, `HANDOFF_3.md`, `HANDOFF_4.md`, `eval_slides.pdf`
- In flight: nothing — Task 3 fully landed; clean tree.
- Master tip: `281a74a09 Merge branch 'chore/ci-bump-node22' into 'master'`. Branch is ahead by 2 commits (`4f01ae765`, `7f2d617aa`).
- Pre-existing red on master (not introduced by this session): 4 W1-era smokes — `tests/smoke/clinic-flow.smoke.ts`, `tests/smoke/copilot-panel.smoke.ts`, `tests/smoke/w2-upload.smoke.ts:203`, `tests/smoke/w2-upload.smoke.ts:303`. Confirmed they fail on origin/master too.

## Open questions / decisions deferred

- **install-local.sh idempotence (carried HANDOFF_3 → 5).** Reusing
  a stale `OAUTH_SYSTEM_CLIENT_ID` still bites silently. Defensive
  change: validate against `oauth_clients` before reuse.
- **Task 4 path A vs B.** Audit `agent/src/graph/supervisor.ts` for
  readiness; pick based on whether wiring is <1 day. The supervisor
  IS in scope per the W2 spec Stage 3; doc retraction is a fallback
  that costs grading points.
- **Task 5 NODE_ENV gating.** install-local.sh writes
  `NODE_ENV=production`. Recommend a separate `AGENT_DEPLOYMENT=prod`
  env so smokes never trip the fatal-exit gate.
- **intake_form / medication_list accept_db.** Pattern is set; each
  follows the same provenance shape. Estimate: 4–6 hours each.
- **W2_PROVENANCE marker → UI affordance.** procedure_result.comments
  now carries a JSON marker. The chart timeline / procedures.php
  surface should detect the prefix and render a "view source" link
  rather than displaying raw JSON. Out of scope this session.
- **CI cost of `eval:record` in pipelines.** Recorder is local-only.
  If grading pushes back, gate it behind `CI_RECORD_TRACES=1` and
  spawn an ephemeral agent in CI.

## How to verify before proceeding

1. `git branch --show-current` — must be `feat/w2-tasks-1-5`.
2. `git log --oneline -1` — `7f2d617aa feat(w2): accept_db lab_pdf writes procedure_order/report/result with provenance`.
3. `curl -sk -o /dev/null -w "%{http_code}\n" http://localhost:3000/health` — 200.
4. `cd agent && npx tsc --noEmit` — clean.
5. `cd agent && npm test` — 619/619 (no new code in unit since Task 2).
6. `cd agent && npm run eval:gate` — `ok: true`, 55 cases.
7. Smokes I touched: `npx playwright test tests/smoke/w2-upload-flows.smoke.ts tests/smoke/w2-doc-card.smoke.ts tests/smoke/w2-real-extraction.smoke.ts tests/smoke/w2-accept-db.smoke.ts --config tests/smoke/playwright.config.ts --reporter=list` — 23/23 pass + 2 skipped real-VLM.
8. `git grep -n "buildSupervisorGraph\\|runSupervisorGraph" agent/src/` — must show ONLY the definitions in `supervisor.ts` itself (no production callers). Task 4 fixes this.
