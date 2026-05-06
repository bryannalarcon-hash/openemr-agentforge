# Handoff 7 — All 5 punch-list tasks complete; MR ready to open

_Written 2026-05-05 by previous Claude instance._
_User hint: "Task 5 complete: stub-extractor hardened — startup gate + WARN log + tier=stub + UI banner. All 5 tasks done; MR ready to open."_

## Current task

Tasks 1–5 of the v2 code-review punch list are all done. The branch
`feat/w2-tasks-1-5` is 4 commits ahead of master, smoke + unit suites
green, eval gate ok=true. Master is protected, so the only thing
left is opening the MR. The next instance should either (a) wait for
the user to merge, then start on the carried-forward items, or
(b) if the user typed "continue", begin the highest-priority deferred
work.

## Progress so far

- [x] **Task 1: OAuth client_credentials.** Repointed
      `OAUTH_SYSTEM_CLIENT_ID` at the registered SBS client. Live FHIR
      fetches now succeed; chat returns real chart data. (HANDOFF_3,
      env-only fix, no commit.)
- [x] **Task 2: recorded-trace eval gate.** New `record-traces.ts`
      drives /extract for 5 `rec-*` cases. Sabotage proof verified the
      recorded tier is the W2 HARD GATE and the inline tier is not.
      Commit `4f01ae765`. (HANDOFF_4.)
- [x] **Task 3: accept_db lab_pdf writes.** procedure_order →
      procedure_report → procedure_result chain with W2_PROVENANCE
      marker in `comments`. intake_form / medication_list return
      `not_implemented`. Commit `7f2d617aa`. (HANDOFF_5.)
- [x] **Task 4: supervisor graph wire-or-retract.** Chose Option B —
      W2_ARCHITECTURE.md §2 marked scaffold-only; main.ts §10 carries
      a wire-path comment. Commit `aa509d158`. (HANDOFF_6.)
- [x] **Task 5: stub-extractor hardening.** Startup gate
      (`refuseProdWithTestOverride`), WARN log on stub fire, tier='stub'
      on response, red UI banner. New column
      `pending_extraction.extraction_tier` self-healed via
      ALTER TABLE IF NOT EXISTS. Commit `10f408548`.
- [ ] **Open the MR.** GitLab printed the URL on push:
      `https://labs.gauntletai.com/bryannalarcon/penemr-agentforge/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fw2-tasks-1-5`.
      No CLI is configured (gh not authed, glab missing) — the user
      opens it manually.

## Where to pick up

Wait for user signal. The branch is shipped; the user said "Talk back
at the end of Task 5" and that has happened. Two likely follow-ups:

```bash
# A. After the user opens + merges the MR:
git checkout master && git pull
# Then any deferred item:
#   - install-local.sh idempotence (validate OAUTH_SYSTEM_CLIENT_ID
#     against oauth_clients before reuse).
#   - intake_form + medication_list accept_db writers — pattern is set
#     by w2_accept_db_lab_pdf in interface/.../public/accept_db.php.
#   - Supervisor graph wire-up (Option A in HANDOFF_6) — ~6h estimate.
#   - W2_PROVENANCE marker UI affordance — strip the prefix in
#     procedures.php / chart timeline and render a "view source" link.

# B. If CI flagged something on the MR:
#    Pull the failed pipeline, fix locally, push. The branch already
#    has the recorded-trace tier wired — extractor regressions show up
#    as a baseline drop, not a typecheck/unit failure.
```

## Relevant files

| Path | Why it matters |
|------|----------------|
| `agent/src/main.ts:597-625` | `refuseProdWithTestOverride` — production fatal-exit gate. Exported for unit testing. |
| `agent/src/main.ts:~210` | Wire-path comment for the deferred supervisor-graph wiring. |
| `agent/src/http/routes/extract.ts:148-185` | useStub branch + WARN log + tier-stamping. |
| `agent/tests/unit/main/startup-gate.test.ts` | 5 unit tests pin the gate behavior. |
| `agent/tests/unit/http/extract-route.test.ts` | 14 tests now (3 new for tier surfacing + WARN log). |
| `agent/tests/eval/gate/record-traces.ts` | Recorder for the load-bearing eval tier. |
| `agent/tests/eval/cases/rec-*.json` + `traces/rec-*.json` | 5 recorded cases. Re-record after extractor changes. |
| `interface/.../public/accept_db.php` | lab_pdf writer + dispatcher. |
| `interface/.../public/upload.php:170-204` | Self-heal CREATE TABLE / ALTER for `extraction_tier` column. |
| `interface/.../public/review.php` | Reads tier from DB, passes into boot. |
| `interface/.../public/review/review.js` | Renders both the patient-mismatch banner (yellow) and the stub-fixture banner (red). |
| `agent/tests/smoke/w2-real-extraction.smoke.ts` | Banner smoke + multi-format real-VLM smokes. |
| `agent/tests/smoke/w2-accept-db.smoke.ts` | accept_db lab_pdf full path + intake_form not_implemented. |
| `W2_ARCHITECTURE.md:141-167` | Supervisor graph "scaffold-only" callout. |
| `.gitlab-ci.yml` | Stage commentary explains the two-tier eval gate. |

## Repo map

- `agent/` — Node TypeScript service. `node --experimental-strip-types --no-warnings src/main.ts` after sourcing the env file.
- `agent/src/main.ts` — composition root. Production startup gate at top of `start()`.
- `agent/src/extraction/` — pdf-extractor (anthropic + stub).
- `agent/src/orchestrator/` — chat loop runner (production /chat path).
- `agent/src/graph/` — supervisor graph (scaffold-only).
- `agent/tests/eval/gate/` — runner.ts, types.ts, record-traces.ts, baseline.json. `--inline-only` / `--recorded-only` filters.
- `interface/modules/custom_modules/oe-module-clinical-copilot/public/` — panel, review, upload, agent_bridge, accept_db.

## Reading map (other MD files)

- `CLAUDE.md` — OpenEMR coding standards + dev workflow. **Read first.**
- `HANDOFF_6.md` — Task 4 retraction (supervisor scaffold-only).
- `HANDOFF_5.md` — Task 3 (accept_db lab_pdf).
- `HANDOFF_4.md` — Task 2 (recorded-trace eval tier).
- `HANDOFF_3.md` — Task 1 (OAuth fix).
- `HANDOFF_2.md` — multi-format extraction (HANDOFF_3 corrects its OAuth misdiagnosis).
- `HANDOFF_1.md` — earliest W2 milestone.
- `W2_ARCHITECTURE.md` — §2 now correctly marks the supervisor graph as scaffold-only; the rest of the doc still describes the loop runner accurately.
- `README-week2.md` — W2 setup guide.
- `EVAL.md` — eval design narrative (pre-dates the recorded tier).
- `planning.md` — local-only running log of bugs (gitignored).

## Workflow expectations

- **Auto mode is on.** User pre-authorized all destructive actions for
  Tasks 1–5 and asked for one check-in at the end of Task 5. That
  check-in goes out alongside this handoff.
- **Master is protected** — push to a feature branch + open MR.
  Active branch: `feat/w2-tasks-1-5`. One MR collects all 5 tasks.
- **Each milestone gets a NEW HANDOFF_<n>.md** via `/handoff`. Never
  modify HANDOFF_1/2/3/4/5/6.
- **Tests must mimic UX** — Playwright in real browser. Default smoke
  uses `EXTRACT_TEST_OVERRIDE=allow` + `X-Extract-Mode: stub`.
  Real-VLM smokes gated on `RUN_REAL_VLM_SMOKE=1`.
- **Verify-don't-trust:** any "shipped" claim must be verifiable
  with `git grep` finding a non-test caller. The supervisor-graph
  retraction (Task 4) is the textbook example.
- **PHI:** never log raw document text or extracted fields. The Task 5
  WARN log on stub fire redacts document_id (sha256-prefix). New
  audit lines must follow the same pattern.
- **Cost discipline.** Default smoke runs hermetic via the stub;
  real-VLM smokes opt-in via `RUN_REAL_VLM_SMOKE=1`; eval recorder
  is local-developer-only.

## Git state

- Branch: `feat/w2-tasks-1-5`
- Last commit: `10f408548 feat(w2): harden the X-Extract-Mode stub override (logs + startup gate + UI banner)`
- Modified: none
- Untracked: HANDOFF_1.md..HANDOFF_7.md, eval_slides.pdf
- Branch is 4 commits ahead of master:
  `4f01ae765` Task 2, `7f2d617aa` Task 3, `aa509d158` Task 4, `10f408548` Task 5.
- Master tip: `281a74a09 Merge branch 'chore/ci-bump-node22' into 'master'`.
- Pre-existing red on master (NOT introduced by this branch):
  4 W1-era smokes — clinic-flow.smoke, copilot-panel.smoke,
  w2-upload.smoke:203, w2-upload.smoke:303. Confirmed they fail on
  origin/master too. Out of scope for this MR.

## Open questions / decisions deferred

- **install-local.sh idempotence** (carried HANDOFF_3 → 7). Validate
  `OAUTH_SYSTEM_CLIENT_ID` against `oauth_clients` before reuse.
- **intake_form / medication_list accept_db writers** (carried
  HANDOFF_5 → 7). Pattern set by `w2_accept_db_lab_pdf`. Estimate
  4–6 hours each.
- **Supervisor graph wiring follow-up** (Option A from HANDOFF_6).
  ~6h. Wire path documented in W2_ARCHITECTURE.md §2 + main.ts §10.
- **W2_PROVENANCE marker → UI affordance.** procedure_result.comments
  carries `W2_PROVENANCE:<json>` on Task 3 rows. Chart timeline /
  procedures.php should detect the prefix and render "view source"
  rather than display raw JSON.
- **Recorded-tier coverage.** 5 cases is enough for the sabotage
  proof but thin for a 50-case golden set. Add 5–10 more if grading
  pushes back.
- **CI-side `eval:record`.** Today the recorder is local-developer-
  only. If grading expects CI to re-record, gate behind
  `CI_RECORD_TRACES=1` and spawn an ephemeral agent.

## How to verify before proceeding

1. `git branch --show-current` — `feat/w2-tasks-1-5`.
2. `git log --oneline -1` — `10f408548 feat(w2): harden the X-Extract-Mode stub override (logs + startup gate + UI banner)`.
3. `git log --oneline ^master HEAD` — must show 4 commits in this order: `10f408548`, `aa509d158`, `7f2d617aa`, `4f01ae765`.
4. `cd agent && npx tsc --noEmit` — clean.
5. `cd agent && npm test` — 627/627 pass.
6. `cd agent && npm run eval:gate` — ok=true, 55 cases.
7. `cd agent && OPENEMR_BASE_URL=https://localhost:9300 W2_TEST_CLEANUP_TOKEN=local-w2-test-secret npx playwright test tests/smoke/w2-upload-flows.smoke.ts tests/smoke/w2-doc-card.smoke.ts tests/smoke/w2-real-extraction.smoke.ts tests/smoke/w2-accept-db.smoke.ts --config tests/smoke/playwright.config.ts --reporter=list` — 24/24 pass + 2 skipped real-VLM.
8. `git grep -n "buildSupervisorGraph\\|runSupervisorGraph" -- 'agent/src/**'` — must show ONLY supervisor.ts self-references (Task 4 retraction holds).
9. `head -30 W2_ARCHITECTURE.md | grep -q "scaffold-only"` — Task 4 doc retraction landed.
10. `docker exec development-easy-mysql-1 mariadb -uopenemr -popenemr openemr -e "SHOW COLUMNS FROM pending_extraction LIKE 'extraction_tier';"` — must list the new column (Task 5 self-heal).
