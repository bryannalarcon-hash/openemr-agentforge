# Handoff 4 — Recorded-trace eval tier shipped; sabotage-tested load-bearing

_Written 2026-05-05 by previous Claude instance._
_User hint: "Task 2 complete: recorded-trace eval tier with sabotage proof; load-bearing for the W2 HARD GATE"._

## Current task

Tasks 1 + 2 of the five-task code-review punch list are done. The eval
gate now has a load-bearing recorded tier (5 cases driven through the
live agent, traces committed to disk) on top of the existing inline
tier. Sabotage proof verified: zeroing extracted `fields[]` in
`pdf-extractor.ts` makes the recorded tier exit 1 while the inline
tier stays 0 — i.e. the recorded tier is the spec's HARD GATE.
Tasks 3–5 (`accept_db` writes, supervisor wire-or-retract, stub-
extractor hardening) remain.

## Progress so far

- [x] **Task 1: OAuth client_credentials.** OAUTH_SYSTEM_CLIENT_ID
      repointed at the registered SBS client
      (`5yolyqpck5gjX7QIkXVZm8S1prNNQbFPhxgFxDcpm9Y`); /chat now
      returns real chart data (active meds + allergies for pid=1).
      Documented in HANDOFF_3.md.
- [x] **Task 2: recorded-trace eval gate.** New `record-traces.ts`
      drives /extract with hand-rolled text PDFs (PNG via pdftoppm
      for intake_form), captures responses → `tests/eval/traces/<id>.json`,
      paired with `cases/rec-*.json` cases that use `trace_ref`.
      `--inline-only` and `--recorded-only` filters added to the
      runner. Baseline rebumped against the 55-case full set.
      Sabotage proof committed in the commit body.
      Branch `feat/w2-tasks-1-5` carries the change at commit
      `4f01ae765`. **Master is protected — pushes go to a feature
      branch + MR.**
- [ ] **Task 3: `accept_db` service-side writes.** Carried open from
      HANDOFF_1 → HANDOFF_2 → HANDOFF_3. lab_pdf → procedure_result;
      intake_form → demographics + allergies + meds + history_data;
      medication_list → MedicationRequest. Each write must record
      `source_doc_id + bbox + quote_or_value`.
- [ ] **Task 4: supervisor graph wire-or-retract.** Verified by grep:
      0 non-test callers. User pre-authorized "all of it"; pick A
      (wire) or B (retract doc) based on time. Recommendation:
      investigate the graph implementation first.
- [ ] **Task 5: stub-extractor hardening.** Production startup check,
      WARN-level log on each stub fire, `tier='stub'` surfaced in
      response, UI banner. Note: install-local.sh writes
      `NODE_ENV=production` for local boxes; the Task 5 fatal-exit
      gate would fire on the dev box without a flip to development.

## Where to pick up

Task 3 — `accept_db` service-side writes.

```bash
# 1. Confirm the branch + agent + recorded gate are still healthy.
git checkout feat/w2-tasks-1-5
git log --oneline -3   # top: 4f01ae765 feat(eval): recorded-trace tier — load-bearing W2 HARD GATE
curl -sk -o /dev/null -w "agent=%{http_code}\n" http://localhost:3000/health
( set -a; eval "$(sudo -n cat /etc/agentforge/copilot.env)"; set +a; cd agent; npm run eval:gate )
# Expect: ok: true, 55 cases, exit 0

# 2. Read the relevant code surface.
sed -n '1,80p' interface/modules/custom_modules/oe-module-clinical-copilot/public/review.php
grep -n "accept_db" interface/modules/custom_modules/oe-module-clinical-copilot/public/review.php

# 3. Locate OpenEMR's services to write through (PSR-4 paths).
ls src/Services/ | head
grep -rln "ProcedureService\|ConditionService\|PrescriptionService" src/Services 2>/dev/null | head

# 4. Implement (in review.php's submit handler, action=accept_db):
#    lab_pdf      → procedure_result rows (one per fields[] entry)
#                   carrying source_doc_id + bbox + quote_or_value.
#    intake_form  → patient_data update for demographics; lists rows
#                   for allergies; prescriptions rows for meds;
#                   history_data update for family_history.
#    medication_list → prescriptions rows / MedicationRequest fhir.
#    Each write records the citation triple in a side column or
#    JSON sidecar (the schema lacks a dedicated provenance column;
#    add one if needed via a Doctrine migration).
#
# 5. Add a Playwright smoke that uploads → accepts to chart →
#    asserts the patient's chart UI shows the new procedure_result
#    rows with the source citation visible. Pattern: open
#    /interface/patient_file/encounter/forms/procedures.php?id=<pid>
#    or the patient's lab tracker. Cite via data-testid.
#
# 6. Sabotage check (parallel to Task 2): introduce a regression in
#    the new write path; the smoke MUST fail.
```

## Relevant files

| Path | Why it matters |
|------|----------------|
| `interface/.../public/review.php:34-95` | Submit handler — currently flips status only; Task 3 wires the per-doc-type service writes here. |
| `agent/src/schemas/extraction.ts` | Source of truth for the field shapes the writes must consume. |
| `library/documents.php:43` | `addNewDocument()` — already used by upload.php; review needed for any "link to source" calls in accept_db. |
| `src/Services/` | OpenEMR PSR-4 services. Likely targets: `ProcedureService`, `ConditionService`, `PrescriptionService`, `AllergyIntoleranceService`. |
| `agent/tests/eval/gate/record-traces.ts` | Recorder. Reuse the HMAC token mint + buildTextPdf helpers if Task 3 also needs a recorded case. |
| `agent/tests/eval/cases/rec-*.json` | Five recorded cases — extend if accept_db semantics need eval-time verification. |
| `agent/tests/eval/traces/rec-*.json` | Committed traces. Re-record after any extractor change. |
| `agent/tests/unit/eval-gate/runner-filters.test.ts` | Locks down the inline/recorded partition behavior. |
| `.gitlab-ci.yml:65-81` | eval-gate stage runs `npm run eval:gate` (full set). |

## Repo map

- `agent/` — Node.js TypeScript service. Run `node --experimental-strip-types --no-warnings src/main.ts` after sourcing the env file.
- `agent/src/extraction/pdf-extractor.ts` — VLM extractor; sabotage in this file is what the recorded tier catches.
- `agent/src/orchestrator/` — chat loop runner (the production path; supervisor graph is scaffold-only — Task 4).
- `agent/tests/eval/gate/` — runner.ts, types.ts, record-traces.ts (NEW), baseline.json.
- `agent/tests/eval/cases/` — `gen-*` (inline) + `rec-*` (recorded) JSON cases.
- `agent/tests/eval/traces/` — committed recorded traces.
- `interface/modules/custom_modules/oe-module-clinical-copilot/` — PHP module: panel, review, upload, agent_bridge.
- `src/Services/` — OpenEMR PSR-4 services that Task 3 will call.

## Reading map (other MD files)

- `CLAUDE.md` — OpenEMR coding standards + dev workflow. **Read first.**
- `HANDOFF_3.md` — previous handoff; OAuth root cause + fix.
- `HANDOFF_2.md` — multi-format extraction + patient-mismatch banner.
- `HANDOFF_1.md` — earliest W2 milestone; "Open questions" still authoritative on `accept_db`.
- `W2_ARCHITECTURE.md` — **read with skepticism.** §3-5 supervisor claim is not true at runtime; Task 4 fixes this.
- `README-week2.md` — W2 setup guide.
- `EVAL.md` — eval design narrative; pre-dates the recorded tier.
- `planning.md` — local-only running log of bugs (gitignored).

## Workflow expectations

- **Auto mode is on.** User pre-authorized all destructive actions for
  Tasks 1–5 and asked for one check-in after Task 5.
- **Master is protected — push to a feature branch + open MR.** The
  current working branch is `feat/w2-tasks-1-5`. Stack subsequent
  task commits on it; one MR at the end (or sub-branches per task,
  if review-size matters).
- **Tests must mimic UX** — Playwright in real browser. Default smoke
  uses `EXTRACT_TEST_OVERRIDE=allow` + `X-Extract-Mode: stub`.
  Real-VLM smokes gated on `RUN_REAL_VLM_SMOKE=1`.
- **Each task gets its own NEW HANDOFF_<n>.md** via `/handoff`.
  Never overwrite or modify HANDOFF_1/2/3.
- **Verify-don't-trust:** any "shipped" claim must be verifiable with
  `git grep` finding a non-test caller.
- **PHI:** never log raw document text or extracted fields. Logs go
  through the existing scrubber.
- **eval:record requires a running agent + AGENT_HMAC_SECRET in env.**
  Costs ~$0.03/run (Haiku 4.5 PDF/image). Re-record after any change
  that affects /extract output and commit the traces.

## Git state

- Branch: `feat/w2-tasks-1-5`
- Last commit: `4f01ae765 feat(eval): recorded-trace tier — load-bearing W2 HARD GATE`
- Modified: `agent/tests/eval/gate/report.json` (timestamp drift only — generated, ignore)
- Untracked: `HANDOFF_1.md`, `HANDOFF_2.md`, `HANDOFF_3.md`, `eval_slides.pdf`
- In flight: nothing — Task 2 fully landed; clean tree apart from the noted artifact.
- Master tip: `281a74a09 Merge branch 'chore/ci-bump-node22' into 'master'`.
- Active MR target: open one at end of Task 5 against master via the
  link GitLab printed on first push:
  `https://labs.gauntletai.com/bryannalarcon/penemr-agentforge/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fw2-tasks-1-5`.

## Open questions / decisions deferred

- **install-local.sh idempotence (carried from HANDOFF_3).** Reusing a
  stale OAUTH_SYSTEM_CLIENT_ID still bites silently. Defensive change:
  validate against `oauth_clients` before reuse. Not done — kept Task 1
  surface tight.
- **Task 4 path A vs B.** Investigate `agent/src/graph/supervisor.ts`
  first; if wiring is <1 day of careful work, do A; otherwise B
  (retract the doc, mark scaffold-only).
- **Task 5 NODE_ENV gating.** install-local.sh writes
  `NODE_ENV=production` for local boxes. The Task 5 brief wants
  startup to fatal-exit when `NODE_ENV=production && EXTRACT_TEST_OVERRIDE=allow`.
  Either flip the local env to `development` or gate on a separate
  `AGENT_DEPLOYMENT=prod`.
- **Recorded-tier coverage.** 5 cases is enough for the sabotage proof
  but thin for the spec's "50-case golden set". The inline tier
  carries the count; the recorded tier carries the load. If grading
  pushes back, add 5–10 more recorded cases with the same recorder.
- **CI cost of `eval:record` in pipelines.** Currently NOT run in CI
  — the recorder requires real Anthropic + a running agent + a
  patient bundle. Developer responsibility to re-record locally and
  commit. If the grader expects CI to re-record, gate the recorder
  behind a `CI_RECORD_TRACES=1` variable and have CI spawn an
  ephemeral agent. Out of scope for this commit.

## How to verify before proceeding

1. `git branch --show-current` — must be `feat/w2-tasks-1-5`.
2. `git log --oneline -1` — `4f01ae765 feat(eval): recorded-trace tier — load-bearing W2 HARD GATE`.
3. `curl -sk -o /dev/null -w "%{http_code}\n" http://localhost:3000/health` — 200.
4. `cd agent && npx tsc --noEmit` — clean.
5. `cd agent && npm test` — 619/619 (includes the 4 new runner-filter tests).
6. `cd agent && npm run eval:gate` — `ok: true`, 55 cases, 5 recorded + 50 inline.
7. `cd agent && npm run eval:gate:recorded-only` — `ok: true`, 5 cases, exit 0.
8. `ls agent/tests/eval/traces/` — must list `rec-ex-01..05.json`.
