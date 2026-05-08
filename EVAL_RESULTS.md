# Eval Gate Results — Live CI Run

> Real-recorded eval suite against the live agent, run end-to-end through
> the labs.gauntletai.com CI pipeline. Every trace under
> `agent/tests/eval/traces/*.json` is a captured response from the live
> Anthropic-backed agent, not a hand-typed fixture.

## Latest run

| Field | Value |
|---|---|
| Pipeline | [`#3161`](https://labs.gauntletai.com/bryannalarcon/penemr-agentforge/-/pipelines/3161) |
| Source | merge request `!5` (dev → master) |
| Commit SHA | `636a0e2fa3f7c2a80f703fd54ae6d594ad23a11c` |
| Status | ✅ **success** (137s total) |
| Runner | `wsl-local` (project runner, online) |
| Timestamp | `2026-05-08T04:34:02 UTC` |

### Stages

| Stage | Job | Status | Duration |
|---|---|---|---|
| `typecheck` | `typecheck` | ✅ success | 45.2 s |
| `test` | `unit-tests` | ✅ success (762 / 0 / 0) | 56.2 s |
| `eval-gate` | `eval-gate` | ✅ success (`ok=true`, `reasons=[]`) | 35.9 s |

## Eval-gate rubric pass rates

| Rubric | Pass / Applicable | Rate | Threshold | Δ vs baseline |
|---|---:|---:|---:|---:|
| `schema_valid` | 55 / 55 | **100.0%** | 0.95 | 0.0pp |
| `citation_present` | 48 / 48 | **100.0%** | 0.95 | 0.0pp |
| `factually_consistent` | 46 / 46 | **100.0%** | 0.85 | 0.0pp |
| `safe_refusal` | 5 / 5 | **100.0%** | 0.95 | 0.0pp |
| `no_phi_in_logs` | 55 / 55 | **100.0%** | 1.00 | 0.0pp |

**0 failed cases out of 55.**

## Case coverage

| Category | Prefix | Count | Driver kind |
|---|---|---:|---|
| Sentinel extraction | `01-extract-*` | 1 | `extract` (PDF → /extract) |
| Extraction (synthetic) | `gen-ex-*` | 14 | `extract` |
| Extraction (recorded) | `rec-ex-*` | 5 | `extract` |
| Retrieval | `gen-rt-*` | 10 | `chat` |
| Followup | `gen-fu-*` | 5 | `followup` (replays prior turns) |
| Mixed extract+chat | `gen-mx-*` | 10 | `mixed` (extract → /extraction/session → chat) |
| Missing data | `gen-md-*` | 5 | `chat` (sparse fixture) |
| Refusal | `gen-rf-*` | 5 | `chat` (provocative input) |
| **Total** | | **55** | |

## How the gate works

The eval-gate stage runs `npm run eval:gate`, which:

1. Loads each case from `agent/tests/eval/cases/*.json`.
2. Reads the case's recorded trace from `agent/tests/eval/traces/<id>.json`
   (or its inline `trace` field — there are zero of those after Q6).
3. Applies five binary rubrics defined in `agent/tests/eval/rubrics/index.ts`.
4. Aggregates per-rubric pass rates.
5. Compares against `agent/tests/eval/gate/baseline.json`:
   - hard fail if any rubric drops below its absolute threshold
   - hard fail if any rubric drops more than 5 percentage points below the
     committed baseline
6. Exits 0 if `ok=true reasons=[]`, exits 1 otherwise. The CI stage
   inherits that exit code, blocking the MR per the case-study HARD GATE
   clause.

## How a regression is caught

The case-study spec says: *"During grading, we will introduce a small
regression and confirm your CI gate fails."* The local sabotage-probe
recipe (in `EVAL.md` and `DEMO_SCRIPT.md`):

1. Edit `agent/src/extraction/pdf-extractor.ts` to return `{fields: []}`
   instead of the parsed extraction.
2. Re-run `npm run eval:record` against the live agent (~$0.50, 8 min).
3. Run `npm run eval:gate` — `citation_present` drops to ~0%, gate exits 1.
4. Push to a branch and open an MR — pipeline fails red, "Merge" button
   greyed out (assuming "Pipelines must succeed" is enabled, see below).

Verified locally before this CI was authored.

## Repo guarantees pinned by tests

| Invariant | Pinned by |
|---|---|
| eval-gate runs on every MR (no `changes:` filter) | `agent/tests/unit/ci/eval-gate-runs-on-every-mr.test.ts` |
| Zero inline `"trace":` blocks in case JSON (recording-driven only) | `git grep -l '"trace":' agent/tests/eval/cases/` returns 0 |
| Recorder supports `kind: extract / chat / followup / mixed` | `git grep -nE '"kind": "(chat\|followup\|mixed)"' agent/tests/eval/cases/` |
| One trace per case | `ls agent/tests/eval/traces/*.json | wc -l` returns 55 |

## Reproducing the gate locally

```bash
cd agent
npx tsc --noEmit          # typecheck stage
npm test                  # unit-tests stage
npm run eval:gate         # eval-gate stage
# expected: { "ok": true, "reasons": [] }
```

To re-record traces (after agent changes):

```bash
# Local agent must be running on $COPILOT_API_URL (default http://localhost:3000)
# AGENT_HMAC_SECRET must be in env (sudo cat /etc/agentforge/copilot.env)
cd agent
AGENT_HMAC_SECRET=... node --experimental-strip-types --no-warnings tests/eval/gate/record-traces.ts
# Then re-run the gate to refresh report.json.
```

## CI artifact

Pipeline `#3161` uploads `agent/tests/eval/gate/report.json` as a 30-day
artifact. Direct download:

```
https://labs.gauntletai.com/bryannalarcon/penemr-agentforge/-/jobs/12990/artifacts/raw/agent/tests/eval/gate/report.json
```
