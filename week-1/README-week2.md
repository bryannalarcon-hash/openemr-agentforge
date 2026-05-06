# Week 2 — Multimodal Evidence Agent (Setup)

> **Companion docs:** [`W2_ARCHITECTURE.md`](./W2_ARCHITECTURE.md),
> [`W2_COSTS.md`](./W2_COSTS.md), [`agent/.env.example`](./agent/.env.example)
> (full env runbook), [`AUDIT.md`](./AUDIT.md), [`USERS.md`](./USERS.md)
> **W1 baseline frozen at:** `git tag w1-final` (commit `8fb7f2611`)

---

## What changed from Week 1

Three new capabilities on top of the W1 Clinical Co-Pilot:

1. **Document ingestion** for `lab_pdf`, `intake_form`, and
   `medication_list`. Side-by-side review screen with editable fields,
   per-field confidence pills, and three outcomes:
   **Accept (write to chart)** / **Accept for conversation** / **Deny**.
   Reachable from the front-desk upload page AND from a paperclip in the
   chat panel.
2. **Hybrid RAG** over a small clinical-guideline corpus
   (USPSTF / CDC / NHLBI / ADA / ACC-AHA — 9 documents, license-vetted).
   BM25 + Voyage dense + Cohere Rerank.
3. **LangGraph supervisor + 4 worker nodes** (intake_extractor,
   evidence_retriever, answerer wrapping the W1 loop runner, critic,
   verifier). Routing decisions are inspectable in Langfuse; dual-tracer
   pattern preserves the W1 trace shape.

Plus a **50-case PR-blocking eval gate** with 5 boolean rubrics (spec §6).

---

## Local quickstart

Prereqs: Docker, Node.js ≥ 20, npm.

```bash
# 1. Boot the OpenEMR + Postgres + Redis stack (W1 unchanged)
cd docker/development-easy
docker compose up --detach --wait

# 2. Install agent deps (--legacy-peer-deps required for langchain peer constraints)
cd ../../agent
npm ci --legacy-peer-deps

# 3. Populate agent/.env from the runbook
cp .env.example .env
# Fill in: ANTHROPIC_API_KEY, VOYAGE_API_KEY, COHERE_API_KEY,
#         AGENT_HMAC_SECRET, OPENEMR_OAUTH_CLIENT_ID/SECRET, LANGFUSE_*
#         (everything else has a sane local default)

# 4. Initialize the RAG schema (one-time per Postgres)
psql -d $RAG_PG_URL -f scripts/sql/rag-init.sql

# 5. Initialize the pending_extraction table (one-time per OpenEMR DB)
mysql -u openemr -p openemr < scripts/sql/pending-extraction-init.sql

# 6. Index the corpus (idempotent; re-run when RAG_INDEX_VERSION bumps)
node --experimental-strip-types scripts/rag-build.ts

# 7. Run the agent
node --experimental-strip-types src/main.ts

# 8. Open https://localhost:9300/ and log in as dr_chen / pass.
#    Misc → Clinical Co-Pilot.
```

Verify:

```bash
# Inner unit tests
npm test

# 50-case eval gate
npm run eval:gate
```

---

## Demo flow

Once local-host is running:

1. **Path A — Front-desk upload:** browse to
   `interface/modules/custom_modules/oe-module-clinical-copilot/public/upload.php`
   with a synthetic lab PDF, click **Accept (write to chart)** → row
   appears in MariaDB with `source_doc_id` + bbox.
2. **Path B — In-chat upload:** open the chat panel as `dr_chen`, click
   the paperclip, upload a PDF, click **Accept for conversation** →
   modal closes, chat shows "Document attached to this conversation". Ask
   "what's the new A1c?" → answer cites the document with a clickable
   chip; the trace shows `attach_and_extract.tier=session`.
3. **Path C — Deny:** upload, click **Deny** → no structured data; later
   ask about the same file → trace shows `attach_and_extract.tier=vlm`
   and the answer caveats unreviewed source.
4. **Citation modal:** click any chip in an assistant bubble. Document
   chips open the source PDF with a page jump; guideline chips show the
   chunk text + license badge; FHIR chips link to the resource.
5. **Lab trend widget:** ask "what's the A1c trend?" — when the answer
   cites an Observation with a LOINC, an inline trend widget renders
   below the bubble.

---

## Files added in W2

* `agent/src/schemas/extraction.ts` — three doc-type schemas
* `agent/src/extraction/` — VLM client + document resolver + Redis
  session store + types
* `agent/src/http/routes/extract.ts` — POST /extract
* `agent/src/http/routes/extraction-session.ts` — POST /extraction/session
* `agent/src/tools/attach-and-extract.ts` — spec-verbatim tool
* `agent/src/tools/retrieve-evidence.ts` — RAG worker tool
* `agent/src/rag/` — chunker + embedder + store + retriever + types
* `agent/scripts/rag-build.ts` — corpus indexer
* `agent/scripts/sql/{rag-init,pending-extraction-init}.sql` — DDL
* `agent/rag/corpus/*.md` — 9 license-vetted guideline documents
* `agent/src/graph/` — LangGraph supervisor + 5 worker nodes
* `agent/tests/eval/{rubrics,gate,cases,fixtures}/` — gate + 50 cases
* `.github/workflows/agent-eval.yml` — PR-blocking gate
* `interface/modules/.../public/{upload,review}.php` + `review/` — review UI
* `interface/modules/.../public/{panel.html,panel.js,panel.css}` —
  paperclip + modal + citation chips + lab-trend widget
* `Dockerfile.agent` — updated for new deps
* `W2_ARCHITECTURE.md`, `W2_COSTS.md`, this file

---

## Env-var reference

Every var the agent reads at startup is in `agent/.env.example` with a
one-line explanation. New W2 vars:

| Var | Required for | Default | Source |
|---|---|---|---|
| `VOYAGE_API_KEY` | RAG embeddings | — | voyageai.com |
| `VOYAGE_MODEL` | Voyage model | `voyage-3-lite` | — |
| `COHERE_API_KEY` | Rerank (with identity fallback) | — | dashboard.cohere.com |
| `COHERE_RERANK_MODEL` | Cohere model | `rerank-english-v3.0` | — |
| `RAG_PG_URL` | pgvector store | — | reuse Langfuse Postgres host |
| `RAG_INDEX_VERSION` | invalidate chunk store | `1` | bump to trigger re-index |
| `EXTRACT_VLM_MODEL` | VLM extraction | `claude-haiku-4-5-20251001` | — |
| `EXTRACT_TIMEOUT_MS` | VLM call timeout | `30000` | — |
| `CONV_EXTRACTION_TTL_SEC` | Accept-for-Conversation TTL | `86400` | — |

W1 vars (`ANTHROPIC_API_KEY`, `LANGFUSE_*`, `REDIS_URL`,
`AGENT_HMAC_SECRET`, `OPENEMR_OAUTH_*`) unchanged.

---

## Hard-gate dry-run

To prove the eval gate blocks regressions (spec §6 hard gate):

```bash
cd agent
# Drop a citation in any case
sed -i 's/"source_type": "guideline"/"source_type": "DROPPED"/' \
    tests/eval/cases/gen-mx-01-a1c-vs-goal.json

npm run eval:gate
# Expect exit 1; reason: "citation_present: 0.96 regressed >5pp from baseline 1.000"

# Restore
git checkout tests/eval/cases/gen-mx-01-a1c-vs-goal.json
```

---

## Ship list (Wave-by-wave commits on master)

| Wave | Commit msg | What landed |
|---|---|---|
| 0 | chore(w2-wave-0): tag w1-final, env discipline, W1 debt fixes | source_type, ClaimClass+, WorkerHandoff, registry pluggable, PHI gate, .env.example, w1-final tag |
| 1 | feat(w2-wave-1): extraction primitives, RAG ingest pipeline, PHP review scaffolding | schemas, vlm/resolver/session-store/attach_and_extract, /extract+/extraction/session, corpus + chunker + embedder + store + script, upload.php/review.php/review.{js,css} |
| 2 | feat(w2-wave-2): LangGraph supervisor + workers, hybrid RAG, in-chat upload UX | LangGraph deps + state + supervisor + 4 nodes + dual-tracer + day-1 trace-shape test, retriever + retrieve_evidence tool, paperclip + modal in panel.{html,js,css} |
| 3 | feat(w2-wave-3): critic node, click-to-source UI, medication_list, lab trend widget | critic node + criticRoute, citation chips + modal, medication_list fixtures, lab-trend SVG widget |
| 4 | feat(w2-wave-4): 50-case golden set, 5 boolean rubrics, PR-blocking CI gate | rubrics, runner, 50 cases, baseline.json, .github/workflows/agent-eval.yml |
| 5 | docs(w2-wave-5): W2_ARCHITECTURE.md, W2_COSTS.md, deploy readiness | this file, W2_ARCHITECTURE.md, W2_COSTS.md, Dockerfile.agent updates, w2-final tag |
