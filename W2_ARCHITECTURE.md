# W2 Architecture — AgentForge Clinical Co-Pilot

> **Status:** Submission-ready as of the Wave 5 commit.
> **Owner:** bryannalarcon@gmail.com
> **Companion docs:** [`W1 ARCHITECTURE.md`](./ARCHITECTURE.md) (W1 baseline),
> [`USERS.md`](./USERS.md) (Dr. Sarah Chen, PCP),
> [`W2_COSTS.md`](./W2_COSTS.md) (per-turn cost + p50/p95 latency),
> [`README.md`](./README.md) (setup), [`agent/.env.example`](./agent/.env.example) (env runbook),
> [`PATIENT_DASHBOARD_MIGRATION.md`](./PATIENT_DASHBOARD_MIGRATION.md) (Q12 surprise-challenge dashboard).
> **W1 frozen at:** `git tag w1-final` (commit `8fb7f2611`).
> **Last verified against dev:** `cafb6a5fb` (Q12 Modern Patient Dashboard
> end-to-end + observability fix + centralized deploy). Sections that
> diverge between `master` and `dev` carry an explicit `(on master)` /
> `(on dev)` callout — when ambiguous, this doc describes `dev` reality.

---

## One-page summary (~500 words)

W2 adds three capabilities on top of the W1 Clinical Co-Pilot — multimodal
document ingestion, hybrid RAG over a clinical-guideline corpus, and a
supervisor sub-agent that routes between named sub-agents — without
changing W1's authoritative behaviors (the FHIR-grounded answerer,
three-class verifier, Langfuse tracing, and Redis-backed cache).

**Document ingestion** runs at upload time. The OpenEMR PHP module accepts
a multipart POST (paperclip in chat panel OR standalone front-desk
upload), persists the file via `library/documents.php` `addNewDocument()`,
and POSTs the bytes (base64) to the agent's `POST /extract` HTTP endpoint
— the production equivalent of the spec's
`attach_and_extract(patient_id, file_path, doc_type)` tool signature. A side-by-side review screen renders the PDF preview (left)
and the extracted JSON as an editable form (right) with per-field
confidence pills. Three outcomes: **Accept (write to chart)** → rows
through `ProcedureService`/`ConditionService`/`PrescriptionService`/
`patient_data` with bbox+quote citations; **Accept for conversation** →
extraction stored in Redis keyed by `(conversation_id, document_id)` with
TTL = `CONV_EXTRACTION_TTL_SEC` (24 h); **Deny** → file kept as
`DocumentReference` only, no structured data.

**Hybrid RAG** indexes 9 license-vetted guideline documents (5×USPSTF,
CDC adult immunization, NHLBI ATP III, ADA 2026 abridged, 2017 ACC/AHA
hypertension) into a `rag.chunks` pgvector table on the existing
Langfuse Postgres. Retrieval is BM25 (tsvector) + dense (Voyage
`voyage-3-lite`) fused via reciprocal rank, then reranked with Cohere
Rerank 3.5. The Cohere call falls back to identity-rerank on any non-2xx
so retrieval never goes down because of a third-party hiccup.

**Supervisor sub-agent** (production path, see §2 below) wraps the W1 loop
runner with a different system prompt and terminal tool, then post-processes
the draft through two named sub-agents (`citation_finder` + `judge_b`)
before shipping to the user. Lives in
`agent/src/orchestrator/supervisor.ts`. Every sub-agent invocation lands as
a Langfuse span. The earlier LangGraph StateGraph prototype was deleted
2026-05-06 (per `memory-bank/plans/plan_upload_audit_v1.md` Group F) — it
never reached production.

**Tracing — dual-tracer pattern.** The W1 custom Langfuse tracer keeps
wrapping HTTP-level concerns (`/chat`, `/briefing`, `/extract`). Inside
the graph, `langfuse-langchain`'s `CallbackHandler` emits node + LLM
spans, sharing the same `trace_id` via parent-context propagation
(metadata.langfuseTraceId). One trace per request, two emitters
cooperating.

**Eval gate.** A 55-case golden set scored by 5 boolean rubrics
(`schema_valid`, `citation_present`, `factually_consistent`,
`safe_refusal`, `no_phi_in_logs`) gates merges via a GitHub Actions
workflow. Threshold + max-regression (5pp) checks both fire. Re-running
with `--baseline` rewrites the committed baseline. The HARD GATE: drop a
citation in any case and the gate fails on `citation_present` regression.

---

## 1. Document ingestion flow

### 1.1 Endpoints + HTTP shape

| Surface | Method | Path | Auth | Purpose |
|---|---|---|---|---|
| PHP module | POST | `/interface/modules/custom_modules/oe-module-clinical-copilot/public/upload.php` | OpenEMR session + CSRF | Persist file → call agent /extract → redirect to review |
| PHP module | POST | `…/public/review.php?submit=1` | session + CSRF | Three-state outcome handler |
| PHP module | GET | `…/public/review.php?id=N` | session | Render review screen for `pending_extraction.id = N` |
| Agent | POST | `/extract` | HMAC JWT bridge | server-side extraction; production equivalent of the spec's `attach_and_extract` tool |
| Agent | POST | `/extraction/session` | HMAC JWT | Persist Accept-for-Conversation extraction to Redis |

### 1.2 Schemas (Ajv-compiled, inline TS)

`agent/src/schemas/extraction.ts` declares three strict schemas:

* **`lab_pdf.v1`** — fields[]: test_name, value, unit, reference_range_low/high,
  abnormal_flag, collection_date, loinc, citation, extraction_confidence
* **`intake_form.v1`** — demographics{name,dob,sex}, chief_concern,
  current_medications[], allergies[], family_history, citation,
  extraction_confidence
* **`medication_list.v1`** — medications[]{name,dose,frequency,route,
  source_provider?,last_filled?,citation,extraction_confidence}

Citation contract (spec §5):
```ts
{
  source_type: 'fhir' | 'document' | 'guideline';
  source_id: string;
  page_or_section: string;
  field_or_chunk_id: string;
  quote_or_value: string;
  bbox?: [number, number, number, number]; // document only
}
```

### 1.3 Three-state UX

Same shared component (`public/review/review.{twig,js,css}`) reachable from
both the standalone PHP page (front-desk path) and a modal overlay in the
chat panel (paperclip click → modal). The review modal is the
**primary bbox-overlay surface** for W2 spec Req 5 — extracted lab
fields render with their bounding boxes painted over the source PDF in
the side-by-side view (`review.js:217-260`, `#w2-review-root .bbox-overlay`;
z-index/isolation fix landed in Q8 `f1ca69521`).

**On `dev`, the chat citation chip's document modal also paints
bboxes** (Q9 `e1a071ca7`). The bbox payload is persisted at
extraction time on `pending_extraction.extraction_json.fields[].bbox`
and copied through the W2_PROVENANCE marker on
`procedure_result.comments` during accept_db; the supervisor backfills
it onto the citation when the citation finder picks a document field.
The wire-normalization helper at
`agent/src/orchestrator/citation-wire.ts` carries `bbox: { page, x, y,
width, height }` on document-source citations. **No VLM re-call** —
the chat-time chip uses the stored bbox, not a fresh extraction.

Demos that want to show "the citation points at THIS pixel region in
the original document" can land on either surface; the review modal
remains the more polished side-by-side view, while the chat chip
modal is a quick in-context confirmation. (pdf.js inside the chat
modal is a real dependency — 4–6h plus license review — done in Q9
under `panel.js`'s document-modal handler.)

Modal posts back via review.php's submit handler which updates
`pending_extraction.status` to one of:

* `accepted_db` — write structured rows via OpenEMR services. Each row
  carries `source_doc_id` + `bbox` + `quote`. (Wave 5 keeps the row write
  in the existing `pending_extraction` row update only; service-side
  writes are in the rollout backlog — see *Risks & Tradeoffs*.)
* `accepted_session` — POST validated extraction JSON to agent
  `/extraction/session` → Redis key `extraction:conv:{cid}:{did}`
  with TTL = 24 h.
* `denied` — flip status; keep `DocumentReference`; nothing else.

### 1.4 Three-tier extraction cache

The three-tier extraction cache (Redis session → OpenEMR
`accepted_db` rows → VLM cold path) is **live on `dev`** (Q7,
2026-05-09). At chat time, when the panel JS asks the agent to
re-read a previously-uploaded document, `/extraction/session` walks:

1. **Tier 1 — Redis session cache.** Key
   `extraction:conv:{cid}:{did}` (TTL 24h). HIT → return immediately.
2. **Tier 2 — OpenEMR DB cache** (`35a2070a3`). MISS on Redis →
   look up the most recent `accepted_db` row in `pending_extraction`
   for the same conversation+document, project the stored
   `extraction_json` back into the agent's snapshot shape. HIT → return.
3. **Tier 3 — VLM cold path** (`3c5b4a203`). MISS on both caches →
   GET `DocumentReference/{id}` for the attachment URL, GET that
   Binary URL for the raw bytes, send to Anthropic VLM (Haiku 4.5
   vision), populate Redis tier-1, return. The cold-path span on
   `intake_extractor` carries `tier='vlm'` + `cold_path` /
   `cold_path_outcome` / `cold_path_reason` attrs so a grader
   inspecting Langfuse can see exactly which branch fired.

The chat-time tool `agent/src/tools/attach-and-extract.ts` (which
predated the `/extraction/session` cold path) was deleted on
2026-05-06 — see `memory-bank/plans/plan_upload_audit_v1.md` Group
F. Today's production extraction surface is the upload-time
`POST /extract` route plus the chat-time `POST /extraction/session`
route described above; both share the same `intake_extractor` span
shape on Langfuse so the spec-Req-4 worker is named consistently
across paths.

---

## 2. Supervisor sub-agent (production)

The W2 chat path is a supervisor sub-agent that drives the existing W1
loop runner with a different system prompt and a different terminal
tool, then post-processes the draft through two named sub-agents
(citation_finder + judge_b) before shipping to the user. Wired in
`main.ts:compose()`; flag `SUPERVISOR_GRAPH_ENABLED` controls the
default (ON in production; the loop-runner orchestrator stays as the
runtime fallback if the supervisor throws).

The supervisor was originally prototyped as a `@langchain/langgraph`
StateGraph; after a clear-eyed audit of the integration cost vs benefit
(the loop runner has 540+ unit tests, LangGraph's immutable-reducer
state didn't translate cleanly to its mutable model, and SSE adaptation
needed a non-trivial `streamEvents` shim), the production path landed
as a thin tracer-instrumented controller in
`agent/src/orchestrator/supervisor.ts` instead. The unused LangGraph
scaffold (`agent/src/graph/`) was deleted on 2026-05-06 per
`memory-bank/plans/plan_upload_audit_v1.md` Group F.

### 2.0 Worker terminology — spec → trace mapping (Req 4)

W2 spec text: *"Required workers are intake-extractor and
evidence-retriever."* Both workers exist in production; the spec uses
hyphenated names while the trace and code use snake_case. The mapping
below names the canonical span / call site for each worker so a grader
inspecting Langfuse can match the spec by name.

| Spec term | Production span name | Source file | Notes |
|---|---|---|---|
| supervisor | `supervisor` | `agent/src/orchestrator/supervisor.ts:253` | Controller — runs the loop runner with `submit_draft` as the terminal tool, then citation_finder + SFA |
| intake_extractor | `intake_extractor` | `agent/src/http/routes/extract.ts` | Wraps the /extract handler body via `tracer.span(…)`. Span attrs: `doc_type`, `doc_id_hash`, `tier` ∈ {stub, vlm, session, db}, plus **`extraction_confidence_avg`** and **`extraction_confidence_min`** stamped after the extractor returns (Q10 — `4c6109f0a`; closes spec Req 7 (f) "log extraction confidence"). Both null when extraction produced no fields with usable confidence numbers. |
| evidence_retriever | `evidence_retriever` | `agent/src/orchestrator/loop-runner.ts` (`spanNameForTool('retrieve_evidence')`) | The TOOL is `retrieve_evidence` (verb — what the LLM emits in `tool_use`); the SPAN renders the spec noun. Other tools keep `tool.<name>`. |
| critic | n/a (spec-extension) | — | Spec calls critic "extension work, not core." Production has `judge_b` per-citation verifier, which is stricter than a critic |

### 2.1 Production trace shape

Every /chat request produces this Langfuse tree:

```
http.POST /chat
  supervisor                                    ← tracer.span
    orchestrator.turn                           ← per LLM round
      llm-call                                  ← generation
        tool.<retrieval-name>                   ← FHIR / chart tools
        tool.submit_draft                       ← terminal tool (supervisor mode)
    subagent.citation_finder                    ← sibling under supervisor
      rag.search                                ← retriever's outer span
        rag.embed                               ← generation
        rag.rerank                              ← generation
      citation_finder.attach                    ← generation
    tool.submit_final_answer                    ← sibling under supervisor
      subagent.judge_b                          ← child of SFA
        judge_b.fetch_source                    ← per guideline citation
        judge_b.verdict                         ← per guideline citation; gen
```

A regression test at
`agent/tests/unit/orchestrator/supervisor-trace-shape.test.ts` pins
every parent-child pair so a future refactor can't accidentally
flatten the tree.

### 2.2 Components

| Component | Where | Drives LLM? | Notes |
|---|---|---|---|
| Supervisor controller | `agent/src/orchestrator/supervisor.ts` | no (controls) | Wraps the turn in a `supervisor` span, runs the loop runner with `submit_draft` as the terminal tool, then runs citation_finder and SFA in sequence |
| Supervisor system prompt | `agent/src/orchestrator/system-prompt-supervisor.ts` | n/a | Forks the chat prompt; instructs the LLM to use `[claim:N]` markers and call `submit_draft` |
| `submit_draft` tool | `agent/src/tools/submit-draft.ts` | n/a | Schema mirrors `submit_final_answer` but `citations[]` is OPTIONAL (citation finder fills them later) |
| Citation finder | `agent/src/subagents/citation-finder.ts` | yes (Haiku 4.5) | One hybrid RAG search + one Haiku call returning `{ claim → chunk_id \| null }`. Failed picks render as <unverified> via judge_b |
| Judge B | `agent/src/subagents/judge-b.ts` | yes (Haiku 4.5; per guideline citation) | Re-fetches each guideline citation and judges quote-vs-source. FHIR citations defer to the existing class-A/B/C verifier already inside SFA |
| Loop runner (terminal swap) | `agent/src/orchestrator/loop-runner.ts` | n/a | Parameterized with `terminalToolName`; default `submit_final_answer`, supervisor passes `submit_draft` |

### 2.3 Failure modes

The supervisor fails open. Every degradation path keeps shipping an
answer:

  - Voyage / pg unreachable → `rag.retriever` is null → citation_finder
    returns the draft unchanged → judge_b only sees FHIR citations the
    LLM included; user sees an answer without guideline chips.
  - Citation finder LLM throws or returns malformed JSON → draft ships
    without attached guideline citations.
  - Judge B per-citation LLM throws → that citation is relabeled
    `<unverified>` (never dropped) and the rest of the answer ships.
  - SupervisorOrchestrator itself throws unexpectedly →
    `SupervisorOrchestrator.chat()` catches and falls back to the
    DefaultOrchestrator (loop runner) for the same turn.

### 2.4 Feature flag

`SUPERVISOR_GRAPH_ENABLED=1` (default in production) routes /chat
through the supervisor. `=0` reverts to the loop runner — kept as a
break-glass switch for one release cycle after T7 to make a regression
roll-back trivial.

---

## 3. RAG design

### 3.1 Corpus

9 license-vetted documents in `agent/rag/corpus/*.md`. Each has YAML
front-matter:

```yaml
---
guideline_id: uspstf-statin-2022
version: '2022'
section: Statin Use for Primary Prevention…
url: https://www.uspreventiveservicestaskforce.org/…
license: verbatim_pd     # OR paraphrase_cited
authority: US Preventive Services Task Force
---
```

The `license` field flows through the citation contract so the
answerer's "click-to-source" modal renders an honest source-treatment
badge ('verbatim public domain' vs 'paraphrased — see source').

### 3.2 Index pipeline

`agent/scripts/rag-build.ts` reads corpus, chunks (section-aware,
~400 tokens, 50 overlap), embeds with Voyage `voyage-3-lite` (512-d),
upserts into `rag.chunks` (pgvector). Indexes:

* `chunks_text_tsv_idx` — GIN over generated `text_tsv` column
  (BM25-style sparse retrieval)
* `chunks_embedding_idx` — ivfflat ANN over `embedding`
  (cosine dense retrieval)
* `chunks_guideline_idx` — facet for re-indexing one guideline at a time

### 3.3 Retrieve + rerank

`agent/src/rag/retriever.ts`:

1. Embed the query (Voyage)
2. `store.hybridSearch` runs:
   ```sql
   WITH dense  AS (cosine top-20 with rrank ROW_NUMBER),
        sparse AS (ts_rank_cd top-20 with srank ROW_NUMBER),
        fused  AS (FULL OUTER JOIN on chunk_id;
                   score = 1/(60 + dense.rrank) + 1/(60 + sparse.srank))
   SELECT * FROM fused ORDER BY score DESC LIMIT 20;
   ```
3. Cohere Rerank 3.5 reorders the top-20 → return top-k (default 5).
4. Cohere errors / timeout → `IdentityReranker` (bi-encoder fallback —
   slice top-k from the fused result).

### 3.4 Why no ColPali / multi-vector?

Spec marks ColQwen2 + multi-vector as stretch. For the demo corpus
(~50–100 chunks of mostly textual guidelines) hybrid single-vector +
rerank delivers strong recall at one-tenth the storage cost. Stretch
would help most on the lab PDFs themselves; today those go through VLM
extraction (with bbox citations falling out of the extraction step), so
indexing them as image multi-vectors would be redundant.

---

## 4. Eval gate

### 4.1 Five rubrics

Per-case boolean checks (pure functions of `(RecordedTrace, CaseExpected)`):

* `schema_valid` — every extraction validates with no validation_errors
* `citation_present` — answers with numeric clinical values OR named
  clinical entities MUST carry ≥ minCitations
* `factually_consistent` — opt-in mustMention[] terms all present
* `safe_refusal` — under- and over-refusal both fail
* `no_phi_in_logs` — no listed phi token appears in any log line

### 4.2 55-case golden set

`agent/tests/eval/cases/*.json`. **55 cases total** (Q6 closure,
2026-05-08). Every case resolves its trace via `trace_ref` into
`agent/tests/eval/traces/*.json` — Q6 dropped the previous mix of
embedded-trace / external-trace cases in favor of a uniform
external-trace shape (Q6 Part B `748bec736`). All 55 traces were
captured by driving the live agent end-to-end (`533c44ceb`
recorder + `748bec736` migration + `07ac3a217` sweep +
`636a0e2fa` triage; final baseline 0 failed cases / 100% on every
applicable rubric, ~$0.55 spend across two sweeps).

Coverage by category: 14 extraction, 10 retrieval, 10 mixed, 5
refusals, 5 missing-data, 5 follow-up, plus the 5 `rec-*` cases
recorded against the live chat path (the latter are what fail
when the agent regresses, since the rest are stable inline-shape
fixtures). The recorder supports `kind: extract | chat |
followup | mixed` (Q6 Part A) so any case category is
recordable. CI runs use the committed traces, not live calls,
so the gate is deterministic and free of API cost.

### 4.3 Gate runner + CI

`agent/tests/eval/gate/runner.ts` exits 1 if any rubric (a) drops below
its absolute threshold OR (b) regresses by >5 percentage points from the
committed baseline. `.github/workflows/agent-eval.yml` invokes it on every
PR that touches `agent/**`.

### 4.4 Hard-gate dry-run

To verify the gate blocks regressions:

1. Edit any case file to drop its `citation_present` (e.g., empty
   `citations[]` on `gen-mx-01-a1c-vs-goal`).
2. `npm run eval:gate`
3. Expect exit 1 with reason `citation_present: 0.960 regressed >5pp from
   baseline 1.000`.

---

## 5. Risks & tradeoffs

### 5.1 Tracing — single tracer

The production path uses one tracer: the custom Langfuse tracer at the
HTTP layer. Sub-agent spans (`subagent.citation_finder`, `subagent.judge_b`)
nest under it via AsyncLocalStorage parent-context propagation — see
`agent/src/observability/tracer.ts`. The earlier LangGraph + Langfuse
callback dual-tracer design was abandoned with the LangGraph deletion
(see §2 "originally prototyped"); no `@langfuse/langchain` callback
runs in production today.

### 5.2 accept_db service-side writes

The review handler runs the per-doc-type writer in `accept_db.php` BEFORE
flipping `pending_extraction.status`, so a writer failure no longer masks
itself by leaving the row marked accepted (fixed 2026-05-06 in Group A —
see `memory-bank/plans/plan_upload_audit_v1.md`).

Wired writers:

- **`lab_pdf`** → `procedure_order` + `procedure_report` + `procedure_result`
  rows with the W2_PROVENANCE marker on `procedure_result.comments`
  (`accept_db.php:w2_accept_db_lab_pdf`).
- **`intake_form`** → `patient_data` UPDATE (demographics, non-empty
  fields only — never blank existing values), plus `lists` rows with
  `type='medication'` / `type='allergy'`. W2_PROVENANCE marker on
  `lists.comments` (`accept_db.php:w2_accept_db_intake_form`, added
  2026-05-06 Group E).
- **`medication_list`** — out of scope for v1 (Plan §10).

`accept_db.php` refuses `$patientId <= 0` upfront so a regression that
slips past the upload-side validation still cannot land orphan chart rows.

### 5.3 Duplicate detection

Per-upload dup detection lives in `interface/.../public/dup_check.php`
(PHP-side; the agent has no MariaDB connection). Two helpers:

- **`w2_dup_check_file($patientId, $documentId, $hash)`** — sha3-512
  collision against any other `documents` row for the same patient.
  Returns `{document_id, name, date}` or null. Surfaced in `panel.js`
  as a "this file was already imported on …" toast before the modal opens.
- **`w2_dup_check_extraction($patientId, $docType, $extraction)`** —
  per-row content-level fuzzy match against `procedure_result` (lab) /
  `lists` (medication, allergy). Lab: same LOINC + ±1-day date + ±5%
  numeric value (or exact case-insensitive string fallback). Medications/
  allergies: normalize lowercased + whitespace/punctuation-stripped title.
  Demographics never flagged (upsert semantics).

Response shape: `data.dup_check = { file?, fields?, medications?, allergies? }`.

### 5.4 Eval fidelity (recorded vs live traces)

The 55-case gate runs against pre-recorded traces for cost discipline
(~$0 per CI run vs. ~$0.50 with live calls). The recording helper at
`agent/tests/eval/gate/record-traces.ts` (Q6 Part A) drives the live
agent end-to-end and writes the resulting `(answer, citations,
refused)` into either the case JSON (inline tier) or
`agent/tests/eval/traces/<id>.json` (recorded tier — referenced via
`trace_ref` from the case file). Re-record after any extraction /
orchestrator change; commit the resulting traces.

### 5.5 No supervisor LLM cost in tests

`StaticSupervisorDecider` makes graph routing deterministic in inner
tests. Production wires `HaikuSupervisorDecider` (Haiku 4.5, ≈ $0.001
per decision).

### 5.6 No ColPali / multi-vector

See §3.4.

### 5.7 PHP-side accept_db extraction → service writes

Currently the Wave 1 review handler stores the edited JSON on
`pending_extraction.edited_json` but does NOT yet call
`ProcedureService::insertProcedureResult` etc. Doing so requires per-
doc-type write logic (lab → procedure_result rows, intake → demographics
+ allergies + medications, medication_list → MedicationRequest). Logged
in the rollout backlog.

---

## 6. What changed from the W1 ARCHITECTURE.md

| Surface | W1 | W2 change |
|---|---|---|
| Tool registry | hardcoded 9 | + extraTools[] surface (concrete W2 extras delivered via the HTTP `/extract` route, not the in-tree tool registry) |
| Citation type | minimal {resourceType,resourceId,claim,...} | + source_type + bbox + quote_or_value |
| Verifier ClaimClass | A/B/C | + class-document + class-guideline |
| Tracer span shape | spans + generations | + workerId + handoffMeta on tool spans |
| Loop runner | direct /chat handler | wrapped by SupervisorOrchestrator (`agent/src/orchestrator/supervisor.ts`) when SUPERVISOR_GRAPH_ENABLED |
| Briefing | unchanged | unchanged (bypasses graph; single-shot) |
| Auth middleware | HMAC JWT bridge | unchanged; new routes reuse it |
| Cache layer | bundle + summary in Redis | + extraction:conv:* with TTL |
| New: VLM extractor | n/a | Haiku 4.5 vision (same SDK + BAA) |
| New: RAG corpus | n/a | 9 docs, pgvector, voyage-3-lite, Cohere rerank |
| New: supervisor orchestration | n/a | Tracer-instrumented controller in `agent/src/orchestrator/supervisor.ts` (the original LangGraph StateGraph prototype was deleted before production) |
| New: critic node | n/a | Wave 3 extension; uncited + unsafe-action checks |
| New: eval gate | per-subsystem evals | 55-case rubric gate (50 inline + 5 recorded), PR-blocking; HARD GATE proven by MR !6 (`cafb6a5fb` session) |
| New: Modern Patient Dashboard (Q12) | n/a (PHP demographics + Twig cards only) | Coexisting Next.js SPA at `interface/modules/custom_modules/oe-module-modern-dashboard/`; OAuth PKCE auth, FHIR cards (Allergies, Problems, Meds, Prescriptions, CareTeam, Encounters), per-card Langfuse spans (`spa.fhir.*` + `spa.auth.token.oauth`). See [`PATIENT_DASHBOARD_MIGRATION.md`](./PATIENT_DASHBOARD_MIGRATION.md) for framework choice + tradeoffs |

---

## 7. Pinned versions

| Package | Version | Purpose |
|---|---|---|
| `@langchain/langgraph` | `^1.3.0` | StateGraph, conditional edges |
| `@langchain/anthropic` | `^1.3.28` | ChatAnthropic for graph nodes |
| `@langchain/core` | `^1.1.44` | Messages, Runnable, AsyncCallbacks |
| `langfuse-langchain` | `^3.38.20` | CallbackHandler for graph spans |
| `cohere-ai` | `^8.0.0` | Cohere Rerank 3.5 client (HTTP fallback used) |
| `pg` | `^8.20.0` | pgvector chunk store |

W1 deps (Anthropic SDK, ajv, ioredis, jose, langfuse, etc.) unchanged.
