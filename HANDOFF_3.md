# Handoff 3 — OAuth fixed; live FHIR fetches now succeed end-to-end

_Written 2026-05-05 by previous Claude instance._
_User hint: "Task 1 complete: OAuth fixed by repointing OAUTH_SYSTEM_CLIENT_ID to the actually-registered client"._

## Current task

Task 1 of the five-task code-review punch list is complete. The
orchestrator's `tokens.getSystemToken()` now succeeds against OpenEMR's
SMART Backend Services token endpoint, and `/chat` returns answers
referencing real chart data (active medications, allergies) for
seed patient pid=1 (Chester802 Aufderhar910). Tasks 2–5 remain
(eval gate, accept_db, supervisor graph wire-or-retract, stub-extractor
hardening). The user authorized all destructive actions for the
remaining tasks and asked for a single check-in at the end of Task 5.

## Progress so far

- [x] **Task 1: OAuth client_credentials.** HANDOFF_2 misdiagnosed the
      root cause. The user-facing client `agentforge-copilot-...` was
      fine. The SMART Backend Services system client whose id was
      stored in the env (`uMUSTwGt4iO-...`) had been dropped from the
      `oauth_clients` table; the registered system client lives at
      `5yolyqpck5gjX7QIkXVZm8S1prNNQbFPhxgFxDcpm9Y` with
      `grant_types=client_credentials` + `jwks_uri=http://172.17.0.1:3000/.well-known/jwks.json`.
      Fix: rewrote `OAUTH_SYSTEM_CLIENT_ID` in both `/etc/agentforge/copilot.env`
      (host) and the OpenEMR container's mirror, restarted the agent,
      verified `/chat` round-trips real FHIR data on two consecutive
      turns. Apache logs no longer show
      `ClientRepository->getClientEntity() no client found`.
- [ ] **Task 2: recorded-trace eval gate.** Inline traces in
      `agent/tests/eval/gate/generate-cases.ts` are tautological. Need
      a second tier that drives the live agent, plus a sabotage test
      proving the recorded gate catches a real regression while the
      inline gate doesn't. Required for the spec's HARD GATE clause.
- [ ] **Task 3: `accept_db` service-side writes.** Carried open from
      HANDOFF_1 → HANDOFF_2. Status flips but no `procedure_result` /
      `lists` / `prescriptions` / `patient_data` writes occur. Each
      write must record `source_doc_id + bbox + quote_or_value` per
      the PRD §5 citation contract.
- [ ] **Task 4: supervisor graph wire-or-retract.** Verified by grep:
      `runSupervisorGraph` and `buildSupervisorGraph` have ZERO
      non-test callers. `agent/src/main.ts` still uses
      `buildOrchestrator` (the W1 loop runner). User said "permission
      for all of it" — pick Option A (wire) or Option B (retract doc)
      based on time budget.
- [ ] **Task 5: stub-extractor hardening.** Add: production startup
      check (`NODE_ENV='production' && EXTRACT_TEST_OVERRIDE='allow'` →
      fatal exit), per-request WARN log when stub fires, `tier='stub'`
      surfaced in `/extract` response, UI banner. Note: the install
      script writes `NODE_ENV=production` for local installs; consider
      flipping to `development` so the gate doesn't fire on the dev box.

## Where to pick up

Task 2 — build the recorded-trace eval gate.

```bash
# 1. Confirm Task 1's fix is still in place.
docker exec development-easy-mysql-1 mariadb -uopenemr -popenemr openemr \
  -e "SELECT client_id, grant_types FROM oauth_clients WHERE grant_types LIKE '%client_credentials%' AND jwks_uri IS NOT NULL;"
# Expect: 5yolyqpck5gjX7QIkXVZm8S1prNNQbFPhxgFxDcpm9Y

sudo -n grep "^OAUTH_SYSTEM_CLIENT_ID=" /etc/agentforge/copilot.env
# Expect: OAUTH_SYSTEM_CLIENT_ID=5yolyqpck5gjX7QIkXVZm8S1prNNQbFPhxgFxDcpm9Y

curl -sk -o /dev/null -w "agent=%{http_code}\n" http://localhost:3000/health
# Expect: 200

# 2. Read the existing eval gate scaffolding.
ls agent/tests/eval/gate/   # generate-cases.ts, runner.ts, types.ts, baseline.json
sed -n '1,80p' agent/tests/eval/gate/generate-cases.ts

# 3. Plan the recorded tier:
#    - npm run eval:record  → spawn agent + Redis, replay cases, capture traces
#    - traces written to agent/tests/eval/gate/recorded-traces/<case_id>.json
#    - rubrics run against recorded traces in CI
#    - sabotage test: introduce empty-fields[] regression in pdf-extractor.ts,
#      confirm recorded gate fails AND inline gate does not, revert before commit
#    - update .gitlab-ci.yml to require the recorded-tier job for merge
```

## Relevant files

| Path | Why it matters |
|------|----------------|
| `agent/src/fhir/oauth.ts` | OAuthTokenSource — uses SMART Backend Services (private_key_jwt) for system token; client_secret is for user-token refresh only. |
| `agent/src/fhir/keys.ts` | Loads/generates the agent signing key; JWKS served at `/.well-known/jwks.json`. |
| `agent/src/main.ts:130-140` | Wires `OAuthTokenSource` with `systemClientId` from env. |
| `deploy/install-local.sh:435-479` | Step 6b registers the system client. The flaky path: re-runs reuse the env's `OAUTH_SYSTEM_CLIENT_ID` even when the DB row was dropped — leading to the failure that just got fixed. |
| `/etc/agentforge/copilot.env` | Host env file (root-owned). `OAUTH_SYSTEM_CLIENT_ID` is the load-bearing knob. Container has its own copy at the same path that must be mirrored. |
| `agent/tests/eval/gate/generate-cases.ts` | **Task 2 starts here.** Currently produces hand-authored inline traces; need a recorded tier. |
| `agent/tests/eval/gate/runner.ts` | Drives the existing inline-trace gate. |
| `agent/tests/eval/gate/baseline.json` | Pass-rate baseline. Numbers are meaningless until the recorded tier exists. |
| `agent/src/graph/supervisor.ts` | Stage-3 deliverable; **0 non-test callers.** Task 4 decides whether to wire or retract. |
| `agent/src/extraction/pdf-extractor.ts` | Task 5 stub-override hardening lives here + `agent/src/http/routes/extract.ts`. |
| `interface/.../public/review/review.js:~290` | Where the Task 5 UI banner ("test fixture data") attaches. |

## Repo map

- `agent/` — Node.js TypeScript service. Run `node --experimental-strip-types --no-warnings src/main.ts` after sourcing the env file.
- `agent/src/fhir/` — `oauth.ts`, `keys.ts`, `client.ts` for SMART Backend Services + user-token refresh.
- `agent/src/graph/` — `supervisor.ts` + worker nodes; **scaffold-only** today.
- `agent/src/orchestrator/` — `agent.ts` (loop runner; production path) + `loop-runner.ts` + `briefing.ts`.
- `agent/tests/eval/gate/` — Stage-4 deliverable; current state is inline-trace tautology.
- `agent/tests/smoke/` — Playwright UX-mimicking tests; screenshots gitignored.
- `interface/modules/custom_modules/oe-module-clinical-copilot/` — PHP module: panel, review, upload, agent_bridge.

## Reading map (other MD files)

- `CLAUDE.md` — OpenEMR coding standards + dev workflow. **Read first.**
- `HANDOFF_2.md` — previous handoff; carries multi-format work (correctly described) but misdiagnosed the OAuth root cause.
- `HANDOFF_1.md` — earlier W2 milestone; "Open questions" remain authoritative for `accept_db`.
- `W2_ARCHITECTURE.md` — **read with skepticism.** §3-5 claims the supervisor wraps the loop runner; not true at runtime. Task 4 fixes this discrepancy.
- `W2_COSTS.md` — per-call cost breakdown.
- `README-week2.md` — W2 setup guide + demo flow.
- `EVAL.md` — eval design + 50-case golden set rationale.
- `planning.md` — local-only running log of bugs (gitignored).

## Workflow expectations

- **Auto mode is on.** Execute autonomously. The user authorized all
  destructive actions for Tasks 1–5 and asked for a single check-in
  after Task 5 completes.
- **Pause-list — usually requires explicit OK, but already pre-authorized:**
  modifying `/etc/agentforge/copilot.env`, killing/restarting the agent,
  `UPDATE oauth_clients`, re-running `deploy/install-local.sh`, force-push.
- **Tests must mimic UX** — Playwright in real browser. Default smoke
  runs hermetically via `EXTRACT_TEST_OVERRIDE=allow` + `X-Extract-Mode: stub`.
  Real-VLM smokes are gated on `RUN_REAL_VLM_SMOKE=1`.
- **Commit + push after every task.** Conventional Commits + an
  `Assisted-by: Claude Code` trailer.
- **Each task gets its own NEW HANDOFF_<n>.md** via the `/handoff` skill.
  Never overwrite or modify HANDOFF_1/HANDOFF_2.
- **PHI:** never log raw document text, patient identifiers, or extracted
  fields. Logs go through the existing scrubber.
- **Verify-don't-trust:** any "shipped" claim in any HANDOFF or in
  W2_ARCHITECTURE must be verifiable with `git grep` finding a non-test
  caller. If grep doesn't find one, treat it as scaffold-only.

## Git state

- Branch: `master`
- Last commit: `281a74a09 Merge branch 'chore/ci-bump-node22' into 'master'`
- Modified: `agent/tests/eval/gate/report.json` (timestamp drift only — generated; safe to discard)
- Untracked: `HANDOFF_1.md`, `HANDOFF_2.md`, `eval_slides.pdf` (user artifacts; not committed)
- In flight: nothing committable from Task 1 (the fix was an env-file
  edit; env files are gitignored). Consider a follow-up commit to
  `deploy/install-local.sh` step 6b to validate `OAUTH_SYSTEM_CLIENT_ID`
  against the live DB on re-run rather than blindly reusing it — this
  is the failure mode that just bit us.
- CI pipeline: https://labs.gauntletai.com/bryannalarcon/penemr-agentforge/-/pipelines

## Open questions / decisions deferred

- **install-local.sh step 6b idempotence.** Reusing a stale system
  client id silently produces a `client_credentials` failure that the
  resilience fallback then masks for end users. A defensive change:
  before reusing `OAUTH_SYSTEM_CLIENT_ID`, query `oauth_clients` for
  the row; if missing, treat the env value as unset and re-register.
  Not done in Task 1 — kept the change surface tight.
- **Task 4 path.** User authorized "all of it"; this instance must
  pick A (wire the supervisor graph) or B (retract the doc) based on
  time/risk. Recommendation: investigate the graph implementation
  first; if it's <1 day of careful work to wire, do A; otherwise B.
- **Task 5 NODE_ENV gating.** install-local.sh writes
  `NODE_ENV=production` for local boxes. The Task 5 brief wants the
  fatal-exit gate to fire when `NODE_ENV=production && EXTRACT_TEST_OVERRIDE=allow`
  — meaning the gate would refuse to start the local agent today.
  Either (a) flip the local env to `NODE_ENV=development` (truthful
  for a dev box), or (b) gate on a separate `AGENT_DEPLOYMENT=prod`
  env so smokes never trip it.

## How to verify before proceeding

1. `docker exec development-easy-mysql-1 mariadb -uopenemr -popenemr openemr -e "SELECT client_id FROM oauth_clients WHERE grant_types LIKE '%client_credentials%' AND jwks_uri IS NOT NULL;"` — must list `5yolyqpck5gjX7QIkXVZm8S1prNNQbFPhxgFxDcpm9Y`.
2. `sudo -n grep "^OAUTH_SYSTEM_CLIENT_ID=" /etc/agentforge/copilot.env` — must echo the same id (host).
3. `docker exec development-easy-openemr-1 grep "^OAUTH_SYSTEM_CLIENT_ID=" /etc/agentforge/copilot.env` — must echo it (container mirror).
4. `curl -sk -o /dev/null -w "%{http_code}\n" http://localhost:3000/health` — must return 200.
5. `tail -20 /tmp/agent.log | grep "prewarm.scan.failed" | head` — must be empty (or only show entries from BEFORE the latest restart).
6. Two-turn `/chat` probe (script at `/tmp/probe_chat.mjs`) with the FHIR UUID `A1A5EDF1-A1AC-4DFD-842E-C857A182E436` (Chester802 / pid=1) must return `final` events with content referencing real medications + allergies (NOT the resilience warning token).
7. `cd agent && npx tsc --noEmit` — clean.
8. `cd agent && npm test` — 615/615 pass (no new code yet, baseline).
