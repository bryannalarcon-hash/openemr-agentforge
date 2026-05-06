# AgentForge Clinical Co-Pilot

A clinician-facing chat panel embedded in **OpenEMR** that answers questions
about the patient currently on the chart. It reads chart data via the FHIR
API, accepts uploaded clinical PDFs, and refuses to write to the chart or to
issue diagnoses or prescriptions. Every claim is cited and re-verified
server-side before it reaches the clinician.

This README is the entry point. Read in this order:

1. `README.md` (you are here) — what this is + 30-second demo
2. `W2_ARCHITECTURE.md` — current production architecture (what runs today)
3. `EVAL.md` — eval design + measured results
4. `DEPLOYMENT.md` *(in `week-1/`)* — Railway walkthrough; will be replaced by `DEPLOY_DOCKER.md` once the un-merged compose stack lands
5. `W2_COSTS.md` — measured + projected per-turn cost
6. `USERS.md` — Dr. Sarah Chen persona + the five MVP use cases

Older W1-only docs are archived under `week-1/`.

---

## 30-second demo (against the local dev stack)

The dev stack is the OpenEMR Docker-Compose at `docker/development-easy/`
plus the agent running locally on port 3000.

### Prerequisites

Before any of the steps below:

- **Docker 24+ with Compose v2** (`docker compose version` should print).
- **Node 22+** — the agent runs via `node --experimental-strip-types`
  which requires Node ≥ 22.6. (`node --version` should print v22.x or
  later.)
- **Passwordless `sudo`** to source the agent env file — or substitute
  `sudo cat` and respond to the password prompt at step 2.
- **An env file at `/etc/agentforge/copilot.env`** (root-owned 0600)
  populated with `ANTHROPIC_API_KEY`, `AGENT_HMAC_SECRET`, and the
  OAuth values. Use `agent/.env.example` as the template:

  ```bash
  sudo install -m 0600 /dev/null /etc/agentforge/copilot.env
  sudo $EDITOR /etc/agentforge/copilot.env   # paste from agent/.env.example, fill secrets
  ```

### Steps

```bash
# 0. (one-time, first clone only) install agent deps
( cd agent && npm ci --legacy-peer-deps )

# 1. Bring up OpenEMR + databases
cd docker/development-easy && docker compose up --detach --wait && cd ../..

# 2. Boot the agent (foreground for the demo)
set -a; eval "$(sudo -n cat /etc/agentforge/copilot.env)"; set +a
cd agent
node --experimental-strip-types --no-warnings src/main.ts
# leave running; open another terminal

# 3. /health should return 200
curl -sk -o /dev/null -w "agent=%{http_code}\n" http://localhost:3000/health

# 4. Open the panel in a browser
#    https://localhost:9300/  — login admin / pass
#    Misc → Clinical Co-Pilot
#    Ask: "What active medications is this patient on?"
```

The panel mints an HMAC JWT in PHP (`tab.php` →
`mintAgentToken()`), the agent verifies it
(`agent/src/main.ts` `buildHmacJwtValidator` at lines 477-525), then
swaps it for a SMART Backend Services system token at FHIR-fetch time
(`agent/src/fhir/oauth.ts`). Answers stream back as Server-Sent Events
with citation chips that point at the FHIR resources the verifier
re-fetched.

---

## What's live on master today (sha `281a74a09`)

✅ **Shipped + production:**

- Single-LLM tool-use loop runner (`agent/src/orchestrator/loop-runner.ts`,
  `runLoop` at line 276; hard ceiling 12 rounds at line 303)
- 9-tool catalog including `submitFinalAnswer` as the terminal tool
  (`agent/src/tools/registry.ts:90-110`)
- Three-class verifier on master: Class A literal field equality
  (`agent/src/verify/class-a.ts`), Class B paraphrased / cross-resource
  judge (`agent/src/verify/class-b.ts`, batched into one judge call per
  reply), Class C dose-rule engine (`agent/src/verify/class-c.ts`).
  Recommendation detector pre-pass at
  `agent/src/verify/recommendation-detector.ts`.
- Document upload + multimodal extraction for `lab_pdf` /
  `intake_form` / `medication_list` schemas
  (`agent/src/extraction/pdf-extractor.ts`,
  `agent/src/http/routes/extract.ts:90-219`,
  `agent/src/schemas/extraction.ts`)
- Accept-for-conversation flow that stashes extractions in Redis
  keyed by `(conversationId, documentId)`
  (`agent/src/http/routes/extraction-session.ts:40-91`)
- Per-request `X-Extract-Mode: stub` override gated by
  `EXTRACT_TEST_OVERRIDE=allow` so smokes can run hermetically
  (`agent/src/http/routes/extract.ts:142-144`)
- Pre-warm worker that fetches FHIR bundles and renders briefings
  out-of-band into Redis (`agent/src/prewarm/`)
- Self-hosted Langfuse v3 tracing (HTTP root span → tool spans →
  generation spans, all stitched per `agent/src/observability/tracer.ts`)
- 50-case eval gate with five binary rubrics defined in
  `agent/tests/eval/rubrics/index.ts`
  (`agent/tests/eval/gate/runner.ts`,
  `agent/tests/eval/cases/*.json`); CI blocks merge on absolute-threshold
  miss OR >5 percentage-point regression vs. the committed baseline
  (`agent/tests/eval/gate/baseline.json`)
- Self-hosted GitLab runner enforces the gate on every push to master
  (`.gitlab-ci.yml`)

🟡 **Code present on master but scaffold-only — not on the production code path:**

- LangGraph supervisor at `agent/src/graph/supervisor.ts`. Verified
  by `git grep "buildSupervisorGraph\|runSupervisorGraph" agent/src/`
  — only self-references in `supervisor.ts` itself; zero callers in
  `main.ts`, `http/`, or `orchestrator/`. The docs that historically
  described the supervisor as "wrapping" the loop runner are
  aspirational; the un-merged `feat/w2-tasks-1-5` branch retracts
  that claim in `W2_ARCHITECTURE.md`.
- RAG pipeline at `agent/src/rag/` (Voyage embedder, Cohere
  reranker, pgvector store). Verified by
  `git grep "Retriever\|VoyageEmbedder\|CohereReranker" agent/src/main.ts agent/src/http/ agent/src/orchestrator/`
  — zero matches outside `main.ts` import audit. The retriever is
  not invoked from any production route.

⏸ **Deferred to un-merged branches** (will land via separate MRs;
this README will be updated when they merge):

- Citation-continuity fix for accepted documents across page refresh
  (`chore/t1-citation-continuity`)
- `class-document` + `class-guideline` verifier classes
  (`chore/t1-citation-continuity`)
- bbox overlay smokes (`chore/t2-upload-preview-bbox`)
- Upload bridge + coverage map (`chore/t3-upload-coverage`)
- `AGENT_DEPLOYMENT=prod` startup gate refusing
  `EXTRACT_TEST_OVERRIDE=allow` (`chore/t4-drain-mocks`)
- `docker-compose.deploy.yml` + `install-fresh.sh` + `/health/live` /
  `/health/ready` split (`chore/t5-deploy-readiness`)
- Recorded-trace eval tier (5 cases driven through the live agent;
  load-bearing for the case-study HARD GATE clause)
  (`feat/w2-tasks-1-5`)
- `accept_db` writes for `lab_pdf` (`procedure_order` →
  `procedure_report` → `procedure_result` chain with
  `W2_PROVENANCE` markers); `intake_form` / `medication_list`
  return `not_implemented` (`feat/w2-tasks-1-5`)
- `refuseProdWithTestOverride` startup gate
  (`feat/w2-tasks-1-5`)
- W2_ARCHITECTURE.md retraction commit marking supervisor +
  RAG as scaffold-only inline (`feat/w2-tasks-1-5`)

The append-only handoff series at `HANDOFF_1.md` … `HANDOFF_7.md`
records the per-task implementation history of the un-merged work.
`agent/.implementation-log.md` records the deployment-readiness
sprint (T1–T5) running in parallel.

---

## Repo map

- `agent/` — Node.js + TypeScript service.
  Run `node --experimental-strip-types --no-warnings src/main.ts`
  after sourcing `/etc/agentforge/copilot.env`.
- `agent/src/orchestrator/` — chat loop runner; the production
  `/chat` path.
- `agent/src/extraction/` — VLM extractor + per-doc-type Ajv
  validators.
- `agent/src/verify/` — three-class verifier + judge LLM +
  recommendation detector.
- `agent/src/graph/` — LangGraph supervisor (scaffold-only on
  master).
- `agent/src/rag/` — Voyage / pgvector / Cohere retrieval
  (scaffold-only on master).
- `agent/tests/eval/gate/` — 50-case eval gate runner +
  baseline.
- `agent/tests/smoke/` — Playwright UX-mimicking tests.
  Screenshots gitignored.
- `interface/modules/custom_modules/oe-module-clinical-copilot/`
  — PHP module: chat panel, paperclip upload, review modal,
  agent_bridge, smart-launch, tab.

The PHP module's `public/` directory on master contains:
`agent_bridge.php`, `panel.{html,css,js}`, `review.php`,
`review/`, `smart-launch.php`, `tab.php`, `upload.php`,
`w2-test-cleanup.php`, `w2-test-seed.php`. `accept_db.php`
lands when `feat/w2-tasks-1-5` merges.

---

## CI

Self-hosted GitLab runner picks up every push to master and every
merge request that touches `agent/**`. Pipeline: `typecheck` →
`unit-tests` → `eval-gate`. A regression below the recorded baseline
(>5 percentage points on any rubric) blocks merge per
`only_allow_merge_if_pipeline_succeeds` on the project.

CI status: <https://labs.gauntletai.com/bryannalarcon/penemr-agentforge/-/pipelines>

---

## License

GNU General Public License 3. See `LICENSE`.
