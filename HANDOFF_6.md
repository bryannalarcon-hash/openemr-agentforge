# Handoff 6 — Supervisor doc retracted (Option B); only Task 5 left

_Written 2026-05-05 by previous Claude instance._
_User hint: "Task 4 complete: chose Option B (retract) — supervisor graph marked scaffold-only in W2_ARCHITECTURE + main.ts wire-path comment"._

## Current task

Tasks 1–4 of the five-task code-review punch list are done. Task 5
(stub-extractor hardening) is the only remaining item: production
startup check, WARN log per stub fire, `tier='stub'` in response,
UI banner. After Task 5, this instance reports back to the user
per the original directive ("talk back at the end of Task 5"). One
MR collects all 5 tasks against `feat/w2-tasks-1-5`.

## Progress so far

- [x] **Task 1: OAuth client_credentials** (HANDOFF_3) — env repointed
      at the registered SBS client; live FHIR fetches succeed.
- [x] **Task 2: recorded-trace eval gate** (HANDOFF_4) — 5 `rec-*`
      cases driven through live /extract; sabotage proof verified the
      recorded tier is the load-bearing HARD GATE.
- [x] **Task 3: accept_db lab_pdf** (HANDOFF_5) — full
      procedure_*/W2_PROVENANCE chain. intake_form / medication_list
      return `not_implemented` (scoped follow-up).
- [x] **Task 4: supervisor graph wire-or-retract.** Chose Option B.
      W2_ARCHITECTURE.md §2 now opens with a "scaffold-only as of
      2026-05-05" callout + a precise wire recipe. main.ts §10 has
      a parallel wire-path comment. Verified by grep that 0
      production callers reference the graph.
- [ ] **Task 5: stub-extractor hardening.** Add: prod startup
      fatal-exit gate, per-request WARN log, `tier='stub'` in
      response, UI banner. Note install-local.sh writes
      `NODE_ENV=production` for local boxes — gate must accommodate.

## Where to pick up

Task 5 — stub-extractor hardening.

```bash
git checkout feat/w2-tasks-1-5
git log --oneline -5     # top: aa509d158 docs(w2): retract supervisor-is-shipped claim

# 1. Sanity check.
curl -sk -o /dev/null -w "agent=%{http_code}\n" http://localhost:3000/health
( set -a; eval "$(sudo -n cat /etc/agentforge/copilot.env)"; set +a; cd agent; npm run eval:gate )
# Expect: ok: true, 55 cases, exit 0

# 2. Locate the stub-override surface.
grep -n "useStub\|EXTRACT_TEST_OVERRIDE\|X-Extract-Mode" agent/src/http/routes/extract.ts
grep -n "EXTRACT_TEST_OVERRIDE\|EXTRACT_PROVIDER" agent/src/main.ts

# 3. Implement Task 5:
#    - main.ts startup: if NODE_ENV==='production' AND
#      EXTRACT_TEST_OVERRIDE==='allow', log a fatal-level error and
#      process.exit(1). PROBLEM: install-local.sh writes
#      NODE_ENV=production. Either flip the local file to
#      'development' OR gate on a separate AGENT_DEPLOYMENT=prod env.
#      Recommendation: check BOTH — production env-vars OR
#      AGENT_DEPLOYMENT=prod must NOT coexist with test override.
#      (In dev, install-local.sh would still emit NODE_ENV=production
#      so the gate must check a deploy-marker, not NODE_ENV alone.)
#    - extract.ts: when stub is selected (the `useStub` branch), emit
#      a WARN log line with principal.userId, doc_type, and a redacted
#      hash of document_id (e.g. crypto.createHash('sha256').slice(0,8)).
#    - Surface 'stub' in the response's `tier` field. Today response
#      data carries `tier: 'vlm'` always — change to 'stub' when the
#      override fired so the UI can render a banner.
#    - review.js: add a banner ("(test fixture data — not a real
#      extraction)") when boot.extraction_json arrives with tier='stub'.
#      But: review.js doesn't see the response shape directly; the
#      tier currently isn't persisted into pending_extraction. Either
#      add a `tier` column, OR pass through the warning in upload.php's
#      response and have panel.js stash a side-channel marker.
#      Simpler: have upload.php ALSO write the tier marker into the
#      pending_extraction.extraction_json under a `_tier` key (the
#      schema doesn't currently strictly forbid additional fields —
#      check `additionalProperties` setting). review.js reads it.
#    - Unit tests: each gate condition + startup check.

# 4. Open the MR after Task 5 finishes:
#    https://labs.gauntletai.com/bryannalarcon/penemr-agentforge/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fw2-tasks-1-5
```

## Relevant files

| Path | Why it matters |
|------|----------------|
| `agent/src/http/routes/extract.ts` | `useStub` branch — Task 5 adds WARN log + tier mutation here. |
| `agent/src/main.ts:~270` | Production composition; Task 5 fatal-exit gate goes near startup, before `buildServer`. |
| `agent/src/extraction/pdf-extractor.ts` | Stub variant returns `tier`-less data today; Task 5 may need to surface it. |
| `interface/.../public/upload.php` | Persists extraction_json; if tier passthrough is needed, the write-to-pending happens here. |
| `interface/.../public/review/review.js:~290` | UI banner attaches alongside the existing patient-mismatch banner. |
| `agent/tests/unit/http/extract-route.test.ts` | Existing override gate tests; extend with tier + log + startup-check coverage. |
| `deploy/install-local.sh:~541` | Writes `NODE_ENV=production` for the local env file. Task 5 should NOT gate on NODE_ENV alone. |

## Repo map

- `agent/` — Node.js TypeScript service.
- `agent/src/http/routes/extract.ts` — `/extract` route + `X-Extract-Mode: stub` override branch.
- `agent/src/main.ts` — composition root; extractor wiring at `pdfExtractor: ...`.
- `agent/src/extraction/pdf-extractor.ts` — Anthropic + stub extractors.
- `agent/tests/unit/http/extract-route.test.ts` — existing override gate tests.
- `interface/modules/custom_modules/oe-module-clinical-copilot/public/` — panel, review, upload, agent_bridge, accept_db (Task 3 added).
- `interface/.../public/review/review.js` — render path for the patient-mismatch banner; precedent for the new "stub data" banner.

## Reading map (other MD files)

- `CLAUDE.md` — OpenEMR coding standards + dev workflow. **Read first.**
- `HANDOFF_5.md` — Task 3 (accept_db lab_pdf).
- `HANDOFF_4.md` — Task 2 (recorded-trace eval tier).
- `HANDOFF_3.md` — Task 1 (OAuth fix).
- `HANDOFF_2.md` — multi-format extraction; misdiagnosed OAuth (HANDOFF_3 corrects).
- `HANDOFF_1.md` — earliest W2 milestone.
- `W2_ARCHITECTURE.md` — §2 now correctly marks the supervisor graph as scaffold-only with a wire-path recipe.
- `EVAL.md` — eval design narrative; pre-dates the recorded tier.
- `planning.md` — local-only running log of bugs (gitignored).

## Workflow expectations

- **Auto mode is on.** User pre-authorized all destructive actions for
  Tasks 1–5 and asked for one check-in after Task 5 only.
- **Master is protected** — push to `feat/w2-tasks-1-5`. Open ONE MR
  at end of Task 5 covering all 5 tasks. MR URL printed by GitLab on
  push.
- **Each task gets a NEW HANDOFF_<n>.md** via `/handoff`. Never
  modify HANDOFF_1/2/3/4/5.
- **Tests must mimic UX** — Playwright in real browser. Default
  smoke uses `EXTRACT_TEST_OVERRIDE=allow` + `X-Extract-Mode: stub`.
  Real-VLM smokes gated on `RUN_REAL_VLM_SMOKE=1`.
- **Verify-don't-trust:** any "shipped" claim must be verifiable
  with `git grep` finding a non-test caller.
- **PHI:** never log raw document text or extracted fields. Logs
  go through the existing scrubber. Task 5's WARN log on stub fire
  must redact document_id (sha256 hash; first 8 chars).

## Git state

- Branch: `feat/w2-tasks-1-5`
- Last commit: `aa509d158 docs(w2): retract supervisor-is-shipped claim; mark graph as scaffold-only`
- Modified: none
- Untracked: `HANDOFF_1.md`, `HANDOFF_2.md`, `HANDOFF_3.md`, `HANDOFF_4.md`, `HANDOFF_5.md`, `eval_slides.pdf`
- Branch is 3 commits ahead of master (`4f01ae765` Task 2, `7f2d617aa` Task 3, `aa509d158` Task 4).
- Master tip: `281a74a09 Merge branch 'chore/ci-bump-node22' into 'master'`.

## Open questions / decisions deferred

- **NODE_ENV gating for Task 5.** install-local.sh writes
  `NODE_ENV=production` even on local boxes, so a literal
  `NODE_ENV==='production' && EXTRACT_TEST_OVERRIDE==='allow' → exit 1`
  gate would refuse to start the dev agent (smokes need both
  `EXTRACT_TEST_OVERRIDE=allow` and the existing local NODE_ENV).
  Recommendation: introduce `AGENT_DEPLOYMENT=prod` and gate on
  THAT instead. Local install-local.sh stays unchanged; production
  deploy adds AGENT_DEPLOYMENT=prod explicitly.
- **tier='stub' surfacing.** The pending_extraction.extraction_json
  schema is strict (Ajv validators in agent/src/schemas/extraction.ts).
  Adding a `_tier` key would fail validation. Two options:
  (a) add a separate `tier` column on pending_extraction (Doctrine
  migration), or (b) carry it as a top-level key in the agent's
  /extract response and have upload.php stash it in a sidecar
  column it owns. (b) is non-invasive.
- **Supervisor wiring follow-up.** The wire recipe in W2_ARCHITECTURE
  §2 + main.ts §10 estimates ~6h. Not in scope for this session.
- **install-local.sh idempotence (carried HANDOFF_3 → 6).** Reusing
  a stale `OAUTH_SYSTEM_CLIENT_ID` still bites silently.
- **intake_form / medication_list accept_db (carried).**
- **W2_PROVENANCE marker → UI affordance (carried HANDOFF_5).**
  procedure_result.comments now carries JSON; UI surfaces should
  detect the prefix and render "view source".

## How to verify before proceeding

1. `git branch --show-current` — must be `feat/w2-tasks-1-5`.
2. `git log --oneline -1` — `aa509d158 docs(w2): retract supervisor-is-shipped claim; mark graph as scaffold-only`.
3. `git grep -n 'buildSupervisorGraph\\|runSupervisorGraph' -- 'agent/src/**'` — must return ONLY `supervisor.ts` self-references (4 matches: type alias, builder export, runner export, runner signature).
4. `cd agent && npx tsc --noEmit` — clean.
5. `cd agent && npm test` — 619/619.
6. `cd agent && npm run eval:gate` — `ok: true`, 55 cases, exit 0.
7. `cd agent && OPENEMR_BASE_URL=https://localhost:9300 W2_TEST_CLEANUP_TOKEN=local-w2-test-secret npx playwright test tests/smoke/w2-upload-flows.smoke.ts tests/smoke/w2-doc-card.smoke.ts tests/smoke/w2-real-extraction.smoke.ts tests/smoke/w2-accept-db.smoke.ts --config tests/smoke/playwright.config.ts --reporter=list` — 23/23 pass + 2 skipped real-VLM.
8. `head -30 W2_ARCHITECTURE.md | grep -q "scaffold-only"` — confirms the retraction landed.
