# Handoff 1 — W2 Multimodal Evidence Agent (post bug-#10 ship)

_Written 2026-05-05 by previous Claude instance._

## Current task

W2 build is feature-complete and 18/18 green across both Playwright smoke
suites. **Tree is clean and pushed to origin master at `7ef45269f`.**
There is no specific in-flight task — the next instance should pick up
whatever the user requests next, OR (if the user just types "continue")
follow the open questions below.

## Progress so far

W2 plan (`/home/green/.claude/plans/lets-talk-about-the-pure-quilt.md`):
- [x] Wave 0 — W1 tag, env discipline, debt fixes
- [x] Wave 1 — extraction primitives, RAG ingest, PHP review scaffolding
- [x] Wave 2 — LangGraph supervisor, hybrid RAG, in-chat upload UX
- [x] Wave 3 — critic, click-to-source UI, medication_list, lab trend
- [x] Wave 4 — 50-case golden set, 5 rubrics, PR-blocking CI
- [x] Wave 5 — deploy readiness + W2 architecture/cost docs
- [x] Bug #5 review modal: iframe + fields render
- [x] Bug #6 inline-preview URL, no goto-source, multi-row Add button
- [x] Bug #7 integer patient_id, seeded multi-row pills, bbox overlays
- [x] Bug #8 PDF preview `<embed>` (replaces blank/pink iframe)
- [x] Bug #9 doc card after accept_session (fixed `chat-log` →
      `messages-container` element-id bug)
- [x] Bug #10 LLM sees session-scoped extraction via `attachedDocs[]`
- [x] CI: `.gitlab-ci.yml` wires 50-case eval gate
- [x] Branches: `master` + `week-1`; no wave tags
- [ ] Wire `accept_db` service-side writes (currently the review handler
      sets `pending_extraction.status='accepted_db'` but does NOT yet
      route per-doc-type rows through `ProcedureService` /
      `ConditionService` / `PrescriptionService` / `patient_data`)
- [ ] Wire upload-time agent `/extract` so `pending_extraction.extraction_json`
      is populated automatically (today every fresh upload uses the
      empty-template path; the seeded path is test-only)
- [ ] Re-record eval traces against the live agent and bump
      `agent/tests/eval/gate/baseline.json`

## Where to pick up

Run the smoke suite once to confirm the local stack still has the
cleanup token before doing anything:

```bash
docker exec development-easy-openemr-1 sh -c 'echo "local-w2-test-secret" > /tmp/.w2-test-token'

cd /home/green/projects/gauntlet/week-1_openemr/agent && \
  OPENEMR_BASE_URL=https://localhost:9300 \
  W2_TEST_CLEANUP_TOKEN=local-w2-test-secret \
  npx playwright test \
    tests/smoke/w2-upload-flows.smoke.ts \
    tests/smoke/w2-doc-card.smoke.ts \
    --config tests/smoke/playwright.config.ts --reporter=list
```

Expect 18 passed.

## Relevant files

| Path | Why it matters |
|------|----------------|
| `/home/green/.claude/plans/lets-talk-about-the-pure-quilt.md` | Source-of-truth W2 plan; cost discipline + waves |
| `planning.md` | Local-only bug log (gitignored); chronological history of bugs #4–#10 |
| `agent/tests/smoke/w2-upload-flows.smoke.ts` | 15 tests covering bugs #4–#7 |
| `agent/tests/smoke/w2-doc-card.smoke.ts` | 3 tests covering bugs #8–#10 (screenshot-driven) |
| `agent/tests/smoke/screenshots/` | gitignored; sub-agents read these to verify visually |
| `agent/src/http/routes/chat.ts` | Bug #10 fix: parses `attachedDocs[]`, summarizes via session-store |
| `interface/.../public/panel.js` | Doc card + INT_PID (integer pid) + conversationAttachedDocs Map |
| `interface/.../public/review/review.js` | `<embed type="application/pdf">`, bbox overlay, no goto-source |
| `interface/.../public/review.php` | mtime cache-bust for review.js/css; inline-preview URL |
| `interface/.../public/upload.php` | self-heal pending_extraction CREATE TABLE; `(int) patient_id` |
| `interface/.../public/w2-test-cleanup.php` | token-gated; reflects `patient_ids_by_doc_id` |
| `interface/.../public/w2-test-seed.php` | token-gated; injects extraction_json for tests |
| `agent/.env.example` | Source of all env vars; production reads `/etc/agentforge/copilot.env` (root-owned) |

## Repo map

- `agent/` — Node.js TypeScript agent service. Run via `node --experimental-strip-types --no-warnings src/main.ts` after sourcing the env file.
- `agent/src/graph/` — W2 LangGraph supervisor + 5 worker nodes (intake_extractor, evidence_retriever, answerer, critic, verifier).
- `agent/src/extraction/` — VLM client + DocumentResolver + ExtractionSessionStore (Redis-backed).
- `agent/src/rag/` — chunker + Voyage embedder + pgvector store + Cohere rerank.
- `agent/tests/eval/gate/` — 50-case rubric gate; runs via `npm run eval:gate`.
- `agent/tests/smoke/` — Playwright UX-mimicking tests; screenshots gitignored under `screenshots/`.
- `interface/modules/custom_modules/oe-module-clinical-copilot/` — PHP module; the chat panel lives at `public/tab.php`, review screen at `public/review.php`.
- `.gitlab-ci.yml` — runs typecheck + 600 unit tests + 50-case eval gate on every push to master and every MR touching `agent/**`.
- `.github/workflows/agent-eval.yml` — same gate kept for portability if the project ever forks to GitHub.

## Reading map (other MD files)

- `CLAUDE.md` — OpenEMR coding standards + dev workflow. **Read first.**
- `W2_ARCHITECTURE.md` — committed source-of-truth for W2 design (worker graph, RAG, eval, risks).
- `W2_COSTS.md` — per-call cost breakdown + p50/p95 latency projections.
- `README-week2.md` — W2 setup guide + demo flow + env runbook.
- `ARCHITECTURE.md` — W1 baseline architecture (auth, verifier, briefing).
- `USERS.md` — Dr. Sarah Chen persona + workflow constraints.
- `AUDIT.md` — Stage-3 audit findings (security, performance, data quality).
- `EVAL.md` — eval design + 50-case golden set rationale.
- `planning.md` — local-only running log of bugs #4–#10 (gitignored).
- `README-week1.md` — W1 deployment baseline (gitignored).

## Workflow expectations

The user has been explicit; don't drift from these:

- **Auto mode is on by default** — execute autonomously, don't pause for trivial confirmations. Pause only for destructive actions (force-push, dropping data, etc.).
- **Tests must mimic UX, not internals** — Playwright in real browser, real login form, real `setInputFiles` against the hidden file input. Sub-agents (Sonnet model) run them and report back with screenshots + DOM probe data.
- **Commit + push after every fix.** Always include the iteration log (Sonnet sub-agent run-by-run) in the commit body.
- **`REGRESSION_HINTS` in `w2-upload-flows.smoke.ts` grows with every UX-visible bug** — add the symptom string to the list so any future PHP fatal / HTML leak / SQL error / "Internal Server Error" is caught at test time.
- **Screenshots at every stage** for any new UX flow test (`page.screenshot({ fullPage: true })` saved under `tests/smoke/screenshots/<test-name>/<ts>-<stage>.png`). Sub-agents read them via the multimodal Read tool.
- **Git structure:** `master` (active) + `week-1` (W1 final product). NO wave tags (deleted earlier per user request). Don't add new tags without asking.
- **Cost discipline:** stub all real LLM/Voyage/Cohere calls in unit tests. Eval gate runs against pre-recorded traces.
- **Session secrets:** never write to a committed file. The Voyage key the user shared earlier should be treated as compromised (in transcript). The agent's prod env lives at `/etc/agentforge/copilot.env` (root-owned, sudo-readable only).

## Git state

- Branch: `master`
- Last commit: `7ef45269f test(w2): structural-only PDF embed checks; 18/18 across both suites`
- Modified: none
- Untracked: none
- In flight: nothing — tree is clean, both branches synced to origin
- CI pipeline: https://labs.gauntletai.com/bryannalarcon/penemr-agentforge/-/pipelines

## Open questions / decisions deferred

- **`accept_db` service-side writes** — when the user clicks "Accept (write to chart)", the row's status flips to `accepted_db` but per-doc-type writes through OpenEMR services aren't wired yet. Lab → `procedure_result`, intake → demographics + allergies + meds, medication_list → MedicationRequest. Each write needs `source_doc_id` + `bbox` + `quote` recorded for citation traceability.
- **Live `attach_and_extract` from upload.php** — currently `pending_extraction.extraction_json` is null on every fresh upload; the empty template renders. Wave 2 plan calls for upload.php to call agent `/extract` synchronously and store the result. Tests use `w2-test-seed.php` to bypass.
- **Bbox overlay alignment** — current implementation positions overlays via percentage of letter-size (612×792) page. Real PDFs may be other dimensions. Visual fidelity is approximate; proper pdf.js canvas integration is the long-term answer.
- **Extraction caching tier 2 (DB)** — `attach_and_extract` tool's tier-lookup queries `pending_extraction` joined with the relevant service tables. The DB query path is implemented but untested end-to-end (because tier-3 VLM cold path isn't exercised yet either).
- **Wave 3 critic in production** — graph supports the critic node but `main.ts` currently doesn't wire `BuildSupervisorGraphDeps.critic`. Toggling it on requires a Sonnet judge. Not urgent.

## How to verify before proceeding

1. `git status` — must be clean.
2. `git log --oneline -3` — top three: `7ef45269f`, `72f6378c0`, `c7dfa541f`.
3. `curl -sk -o /dev/null -w "%{http_code}\n" http://localhost:3000/health` — agent must return 200. If 000, restart: `bash /home/green/projects/gauntlet/week-1_openemr/deploy/install-local.sh --without-langfuse` (NB: skips `npm install`'s peer-dep failure if you run it manually; just relaunching node directly is fine if the env is already loaded).
4. `docker ps --format "{{.Names}}"` — must show `development-easy-openemr-1`, `agent-redis`, `langfuse-postgres` healthy.
5. `docker exec development-easy-openemr-1 cat /tmp/.w2-test-token` — must echo `local-w2-test-secret`. If missing, re-seed: `docker exec development-easy-openemr-1 sh -c 'echo "local-w2-test-secret" > /tmp/.w2-test-token'`.
6. `cd agent && npm run typecheck` — clean.
7. Optional smoke: `cd agent && OPENEMR_BASE_URL=https://localhost:9300 W2_TEST_CLEANUP_TOKEN=local-w2-test-secret npx playwright test tests/smoke/w2-upload-flows.smoke.ts tests/smoke/w2-doc-card.smoke.ts --config tests/smoke/playwright.config.ts --reporter=list` — expect 18/18.
