# Users & Use Cases — AgentForge Clinical Co-Pilot

> **Status:** Submission-ready, **revised post-build (2026-05-03)** to reconcile the
> planning narrative against what actually shipped. Where the original plan and the
> as-built deployment diverged, the planning sentence is preserved and a `[built:]`
> or `[deferred:]` qualifier is added — see §3.5 (use-case scoreboard) and §8 (what
> changed during build) for the consolidated diff.
> **Owner:** bryannalarcon@gmail.com
> **Dates:** drafted 2026-04-27, finalized 2026-04-28, build-aligned 2026-05-03.
> **Last verified against dev:** `cafb6a5fb`. The original
> "operational state today" section below was anchored on master
> `281a74a09`; **`dev`** has since promoted Q5–Q12 (supervisor / RAG /
> critic in the production hot path, citation continuity + bbox
> overlays on chat chips, three-tier extraction cache live with VLM
> cold path, modern patient dashboard SPA shipped). Where the as-built
> shape on `dev` diverges from `master`, this doc carries explicit
> `(on master)` / `(on dev)` callouts. `master` itself is now
> **`cafb6a5fb` as of 2026-05-10** (MR !5 + MR !7 promoted), so the
> two branches converge for this trailer.
> **Companion docs:** `W2_ARCHITECTURE.md` (capabilities → UCs), `DEPLOYMENT.md`
> (live deployment), `W2_COSTS.md` (per-turn cost),
> `PATIENT_DASHBOARD_MIGRATION.md` (Q12 modern dashboard surprise
> challenge). Every capability must trace back to a use case in §3 here.
> **Live deployment:** https://openemr-production-2bd3.up.railway.app/ — log in as
> `dr_chen` / `pass`, then **Misc → Clinical Co-Pilot** (or
> **Misc → Modern Dashboard** for the Q12 surprise-challenge SPA).

## Operational state today (dev `cafb6a5fb`)

What works end-to-end on `dev` (and now also `master`, since
MR !5 + MR !7 promoted to `cafb6a5fb`), and what's still spec-
aspirational. (Detail per use case in §3.5.)

- ✅ **Works end-to-end on `dev` / `master`:** UC-1 pre-visit briefing
  (auto-renders for next-scheduled patient via prewarm + Redis L2
  cache); UC-3 medication provenance and UC-4 lab-trend Q&A through
  chat (cited, verified, marker-substituted with always-attached
  citations per Q5 `421807780`); refusal posture (off-topic, multi-
  patient, prescriptive language) is enforced by the recommendation
  detector at `agent/src/verify/recommendation-detector.ts` and the
  `submit_final_answer` loop. Document upload + extraction (lab_pdf /
  intake_form / medication_list) works through `/extract`. Bbox
  overlays paint on BOTH the review modal (Q8 `f1ca69521`) AND chat
  citation chips (Q9 `e1a071ca7`). `accept_db` writes the lab_pdf
  procedure rows + the intake_form patient_data + lists rows
  (Group A/E, 2026-05-06).
- ✅ **Supervisor + RAG + critic are in the production hot path** on
  `dev`. The W2 spec's "supervisor + 2 workers" topology is wired:
  every `/chat` turn opens a `supervisor` span, runs the loop runner
  with `submit_draft`, then `subagent.citation_finder` (with
  `rag.search` underneath) and `subagent.judge_b` per guideline
  citation. Feature-flagged on `SUPERVISOR_GRAPH_ENABLED=1`
  (default ON; break-glass off retains the W1 loop runner).
  ⚠ On `master 281a74a09` (the previous "verified" sha), supervisor /
  RAG / critic were `scaffold-only`. That's the version that older
  W2_COSTS.md text reflects.
- ✅ **Three-tier extraction cache live** (Q7, 2026-05-09). Chat-time
  `/extraction/session` walks Redis → DB cache (`pending_extraction`)
  → VLM cold path (`DocumentReference` + Binary fetch). Cold-path
  span attrs on `intake_extractor` (`tier`, `cold_path`,
  `cold_path_outcome`, `cold_path_reason`).
- ✅ **Modern Patient Dashboard SPA** (Q12, surprise challenge,
  2026-05-10). Coexisting Next.js SPA at
  `interface/modules/custom_modules/oe-module-modern-dashboard/`,
  shipped under both entry points: top menu **Misc → Modern
  Dashboard** and an "Open in Modern Dashboard" button injected on
  the demographics-page section list (deep-links straight to the
  patient page via pid → FHIR uuid resolution). ACL gate
  `['patients', 'demo']`. See [`PATIENT_DASHBOARD_MIGRATION.md`](./PATIENT_DASHBOARD_MIGRATION.md).
- ⏸ **Spec-aspirational, not yet wired anywhere:** medication_list
  accept_db writer (Plan §10 — out of v1 Req 1 scope); multi-document
  chat context; clinician-side OAuth session bridge so the modern
  dashboard skips its own login form (Q21 deferred — see
  `memory-bank/queue.md`).

The single biggest gap between what readers expect from this doc
and what runs on master today is the supervisor-as-shipped framing.
The loop runner at `agent/src/orchestrator/loop-runner.ts:276` is
the production `/chat` path; the supervisor in `agent/src/graph/`
is offline.

---

---

## 1. Target User

**Dr. Sarah Chen, a family-medicine PCP running a 20-patient outpatient day.**
(Originally drafted as "Dr. M." in §1; the deployed seed creates the
`dr_chen` user — `pc_aid=8` on the Railway MySQL — and the smoke
suite at `agent/tests/smoke/clinic-flow.smoke.ts` logs in as her.)

Mid-career PCP at a community clinic. Schedule is built in 15-minute slots: a mix of scheduled follow-ups for chronic-disease patients (hypertension, type-2 diabetes, CHF, hyperlipidemia, COPD) and a smaller number of acute / new-complaint visits. About 60–70% of the panel is known to her; the remainder are covered-for or new-to-clinic. She reviews charts in the **~90 seconds between rooms** — the time it takes to leave one exam room, glance at the next chart on her workstation, and walk to the next door. Risk tolerance is moderate-conservative: she will act on agent output that is verifiable against the chart, but will not accept synthesis that cannot be traced to a specific encounter, lab, problem, or medication record. She values speed, but **a wrong answer costs more than a slow one** — the agent must refuse rather than guess.

### Why this persona (vs. ED resident or hospitalist)
- **Demo-data fit.** The Synthea bundles we imported are multi-decade longitudinal outpatient records (`Encounter.class = AMB`). They model exactly this scenario; ED triage timestamps and inpatient rounding events are not in the data and would have to be synthesized.
- **Architecture fit.** The as-built pre-warming pipeline (`ARCHITECTURE.md` §4.2, §4.9) is driven entirely by the **appointment schedule** — it scans `Appointment` resources in the next 30-min window and active `Encounter` resources, and warms bundles + briefings for those patients. There is no **patient-registration event listener** wired up, so the ED-resident workflow ("warm a chart the moment a walk-in is registered") is **not viable as-built** — it would require subscribing to a `PatientService::CREATED` (or equivalent) event and adding a registration-driven trigger to the prewarm worker. PCP, in contrast, gets the right behavior for free from the existing appointment scan. Hospitalist rounding has a similar gap: there's no admission-event trigger; we'd need to extend the Encounter scan to include just-created `class=IMP` rows.
- **Strong "agent > UI" defense.** A PCP between rooms is the case study's stated 90-second scenario. The questions she asks are open-ended, multi-turn, and synthesis-heavy — exactly where a chat surface beats a dashboard.
- **Latency budget is real.** A hospitalist rounding for two hours has time to navigate tabs; a PCP between rooms does not.

---

## 2. Workflow

### 2.1 The 30 seconds before the agent is opened

Dr. Chen has just walked out of room 4 (a 10-minute hypertension follow-up that
ran 14 minutes). She is walking down the hall toward room 5. Her workstation has
OpenEMR open. The agent panel sits behind **Misc → Clinical Co-Pilot** (menu
entry injected at boot by the deploy seed).

In the as-built deployment the panel boots with an **HMAC identity JWT** minted
server-side by `tab.php` (`mintAgentToken()` at lines 472-486), shared-secret
signed with `AGENT_HMAC_SECRET`; the agent swaps it for a SMART Backend Services
system token at FHIR-fetch time (`agent/src/orchestrator/refresh-token.ts`). The
SMART EHR launch originally planned in §2.4 was reduced to this — see §8 for why.

When the panel mounts, `loadInitialPatient` (`panel.js` line 250) asks the agent
for the user's next-scheduled appointment, pins to that patient, kicks off a
briefing render, and starts a countdown ticker. The schedule extender
(`deploy/seed/extend-overnight-schedule.sh`) keeps `dr_chen` covered 24 h/day
through 2026-05-22 (480 slots, `pc_aid=8`) so this lookup always resolves during
demo / smoke runs.

She has roughly 60–90 seconds between sitting down and the patient being roomed.
What she needs in that window is **not** the chart — she will read the chart in
front of the patient. What she needs is *orientation*: what's changed since last
time, what was outstanding, what should drive the visit.

### 2.2 What she needs from the first interaction
- A **scoped, opinionated briefing** — measured: **<2 s on a cache hit, ~6-8 s
  cold render** (Layer-2 Redis is keyed `summary:{site}:{userId}:{patientId}:{appointmentId}`;
  see `agent/src/orchestrator/briefing.ts`).
- The briefing must be **specific to this patient's reason for today's visit**
  (annual physical vs. diabetes follow-up vs. acute back pain produce very
  different briefings) — implemented via a role-tailored system prompt
  (`feat(briefing): role-tailored prompt — provider vs nurse vs admin`).
- It must surface **change-since-last-visit**: new labs, new meds, new problems,
  last visit's outstanding action items.
- Every claim must be traceable to a specific FHIR resource so she can pull it
  up in the chart if she wants to verify. (Citation links were dropped from the
  rendered briefing prose per `041f4f91f fix(panel): drop citation links` —
  citations are kept for the verifier but not shown inline; UI reads cleaner.)

### 2.3 What she does with the output
- **Most common:** glances, internalizes, walks into the room. No follow-up.
- **Sometimes:** asks a clarifying question ("when did the A1C start trending up?",
  "what was the indication for the gabapentin?"). These are **drilldowns**, not
  new questions — they presuppose the briefing. Measured chat reply latency in
  the live deployment: ~3 s for direct-fact queries, 5–15 s for list-shaped
  queries (the verifier's batched judge dominates the tail; see §6).
- **Occasionally:** discovers something the briefing surfaced that warrants a
  chart action (medication safety question, missing follow-up). She switches to
  the chart, takes the action, returns to the visit flow.

### 2.4 Hard constraints the agent must respect
| Constraint | Implication |
|---|---|
| 90-second visit budget | First useful output ≤ 3 s. Follow-ups ≤ 5 s. **As built:** briefing ≤ 2 s on cache hit; chat replies 3–15 s depending on shape. |
| She trusts the chart, not the agent | Every claim must cite a FHIR `resource.id`; unverifiable claims must be dropped or flagged. **As built:** verifier runs per-citation, Class A/B/C dispatched at `agent/src/verify/verifier.ts`; failed claims are stripped from the final answer. |
| Read-only by clinical convention | Agent must not write to the chart. (Enforced architecturally — `ARCHITECTURE.md` §2.2.1.) |
| She is the licensed clinician | Agent must not give a diagnosis or a treatment recommendation as a first-class output; it must surface evidence and defer the judgment. **As built:** stage-1 recommendation detector at `agent/src/verify/recommendation-detector.ts`. |
| Patient-context launch | The agent has access to **this patient only**, scoped by the launch token. It cannot see other patients on the schedule unless she explicitly switches charts. **As built:** the panel exposes a patient picker (`#patient-picker-toggle` in `panel.js`) so Dr. Chen can switch off the auto-pinned scheduled patient; ACL gate at the agent's HTTP layer keys cache by `userId × patientId`. |

---

## 3. MVP Use Cases

Five use cases. Each is narrow, traceable to FHIR-accessible data, and defended on agent shape (vs. dashboard / list / chart view).

> **Tracing rule:** every agent capability in `ARCHITECTURE.md` must map to a use case below. Capabilities without a match get cut.

---

### UC-1 — Pre-visit briefing ("orient me to this patient")

**Trigger / context.** Patient chart auto-opens 30 s before scheduled appointment. Agent panel is already in patient-context (SMART launch token). Briefing is **pre-rendered** out-of-band per `ARCHITECTURE.md` §4.9 stage 2 and sits in `summary:{site}:{userId}:{patientId}:{appointmentId}`.

**Input phrasing.**
- (Implicit, on chart open: no clinician input — briefing surfaces automatically.)
- "Brief me on Mrs. R."
- "What's changed since her last visit?"
- "Anything I need to know before I go in?"

**Output shape.** 4–8 line scoped briefing:
- One-line patient framing (age, sex, top 2–3 active problems).
- Reason for today's visit (from appointment type / `Appointment.reasonCode`).
- Δ-since-last-visit: new meds, new labs out of range, new problems, outstanding from last visit's plan.
- Relevant chronic-disease metrics (A1C if diabetic, BP trend if hypertensive).
- Each line carries a `[ref: Resource/id]` citation.

**Why an agent (vs. a static summary panel).**
- The briefing's *shape* varies by reason-for-visit. A diabetes follow-up wants A1C trend + med adherence; an annual wants screening gaps; an acute back pain wants prior MSK history + opioid posture. A static panel would either show all-of-the-above (cluttered, unread) or one-of-the-above (wrong half the time). An LLM picks the right shape.
- Synthesis across resource types (problems × meds × labs × last encounter) is exactly what an LLM does well and a list view does poorly.
- **Multi-turn is the value-add:** the briefing is the entry point, and Dr. Chen can drill down (UC-3, UC-4) without re-establishing context.

**Guardrails / refusals.**
- No diagnosis, no treatment recommendation. Surface evidence, not judgment.
- If a cited resource cannot be re-fetched on verification, the line is dropped (silent) with a count shown ("2 items hidden — verification failed").
- Briefing is generated under the user's token; cannot mix in data from another patient.

**Success criteria.**
- Time-to-first-token on a Layer-2 cache hit: target ≤ 200 ms; **measured locally: avg 61 ms, median 6 ms, p95 356 ms** (`COSTS.md` Langfuse export). Cloud TTFT measured at 357 ms on the live Railway smoke (`AUDIT.md` §2.4) — within budget.
- 100 % of clinical claims carry a FHIR `resource.id` citation (citations are required by the verifier even though they're now hidden from the rendered prose per `041f4f91f`).
- Verification re-fetch succeeds on ≥ 95 % of cited claims (target; eval driven).
- In informal walk-through: PCP can act on the briefing without opening the chart in ≥ 70 % of routine follow-ups.

**Capabilities implied.**
- Pre-summarization pipeline (`ARCHITECTURE.md` §4.9 stage 2).
- `get_patient_summary`, `get_active_problems`, `get_active_medications`, `get_recent_labs`, `get_recent_encounters`, `get_allergies`.
- Verification re-fetch is built into the `submit_final_answer` tool handler (each cited resource is fetched live before the final answer renders) — no separate `get_resource_by_id` tool.
- Role / reason-for-visit injection in the system prompt (provider vs nurse vs admin tailoring per `feat(briefing): role-tailored prompt`).

**Data sources (FHIR).** `Patient`, `Condition`, `MedicationRequest`, `Observation` (lab category), `Encounter`, `AllergyIntolerance`, `Appointment`.

---

### UC-2 — Medication ↔ problem reconciliation ("does this list make sense?")

**Trigger / context.** Mid-visit or pre-visit. Dr. Chen wants to know whether the medication list and the problem list are internally consistent — orphan meds (drug present, no matching indication on the problem list) or untreated problems (chronic problem with no matching first-line therapy).

**Input phrasing.**
- "Any orphan meds on this patient?"
- "Are her meds aligned with her problem list?"
- "Is there anything she's on that doesn't match a diagnosis?"
- "Is there a problem she's not being treated for?"

**Output shape.** A short structured pass:
- **Orphan meds (N):** drug → no matching active problem. Each item cites `MedicationRequest/id`. If the agent can find a candidate indication in encounter notes, it surfaces the candidate and cites `Encounter/id`; otherwise it says "no indication found in problem list or recent encounters."
- **Untreated problems (N):** chronic problem with no active medication of the expected class. Each item cites `Condition/id`. Phrased as observation, not recommendation — "active diagnosis of T2DM with no active oral antihyperglycemic on the medication list."

**Why an agent (vs. a list view or rules engine).**
- Mapping medications to indications is **fuzzy reasoning over text** — it requires reading drug names, knowing therapeutic classes, and inferring candidate indications from encounter notes when the problem list is silent. A pure rules engine would need a hand-curated drug-to-indication ontology that does not match what's in the chart.
- The output is **conversational by nature**: "what about the gabapentin?" is the obvious follow-up, and the agent should be able to pull the originating prescription's encounter and indication on demand (which is UC-3).
- A static list view would force *everyone* to be flagged as orphan/untreated and create alert fatigue. The agent suppresses the obvious matches and only surfaces the ambiguous ones.

**Guardrails / refusals.**
- Output is **observational**, not prescriptive. Never says "should be on X." Says "no active medication of class X for active diagnosis Y."
- Refuses to interpret off-label use without a chart-grounded indication.
- Does not compute drug-drug interactions in MVP (out of scope; defer to a real interaction database).

**Success criteria.**
- Latency ≤ 5 s for the full reconciliation pass (cached bundle hit + 1–2 follow-up FHIR calls).
- 0 false-positive "orphan med" calls where the indication is plainly on the problem list (eval gate).
- Every flagged item has a citation; un-citable items are not shown.

**Capabilities implied.**
- Cross-resource reasoning (Conditions × MedicationRequests × Encounters).
- `get_active_problems`, `get_active_medications`, `get_recent_encounters`, `get_encounter_note`. The model composes the med→encounter→indication traversal from these — no dedicated `get_medication_history` / `get_encounter_detail` tool.
- Specialty/clinical-knowledge prompt scaffolding (drug class ↔ indication intuition).

**Data sources (FHIR).** `Condition`, `MedicationRequest`, `Encounter`, `DocumentReference` (for note text if available).

---

### UC-3 — Medication provenance ("why is this patient on X?")

**Trigger / context.** Dr. Chen sees a medication on the active list and does not recognize the indication — either a drug she didn't start, or one she started years ago and has forgotten the context for. Often follows UC-2 ("you flagged gabapentin as orphan — why is she on it?").

**Input phrasing.**
- "Why is she on gabapentin?"
- "Who started the metformin and when?"
- "What was the indication for the warfarin originally?"

**Output shape.** A provenance chain, oldest → newest:
1. Originating prescription: `MedicationRequest/id`, prescriber, date, dose.
2. Originating encounter: `Encounter/id`, date, type, brief reason.
3. Documented indication: from the encounter's `reasonCode` / `reasonReference`, or, if absent, the active problem matching the drug's class at that time.
4. Subsequent dose changes / renewals: list with dates and `MedicationRequest/id`s.

If no indication can be found, the agent says so explicitly: *"No indication recorded in the originating encounter. Drug class suggests [X] but no matching active or resolved problem was documented at that time."*

**Why an agent (vs. clicking through the chart).**
- This question requires **traversing FHIR resource references** (MedicationRequest → Encounter → Condition / reasonCode), and the answer is naturally a **narrative**, not a row in a table. UI navigation forces the clinician to do the traversal manually across 3–4 screens.
- The "if I can't find it, say so" behavior is hard for a deterministic UI to do well — UIs tend to show empty fields rather than narrate the absence.
- Multi-turn drilldown is natural: "ok and was anything ever documented later?" → another FHIR call, same conversation.

**Guardrails / refusals.**
- Refuses to **infer** an indication that is not in the chart. If the indication is missing, it says missing.
- Cites every step of the chain. A claim without a citation is dropped.
- Does not recommend continuing or stopping the medication.

**Success criteria.**
- ≤ 5 s latency for the full chain on a cache-warm patient.
- The originating-encounter date in the agent's response matches the FHIR record exactly (eval gate; off-by-one is failure).
- "Indication not found" is preferred over a hallucinated plausible indication. Eval includes synthetic patients where the indication is genuinely absent.

**Capabilities implied.**
- Resource-reference traversal (MedicationRequest.encounter → Encounter, MedicationRequest.reasonReference → Condition).
- `get_active_medications`, `get_recent_encounters`, `get_encounter_note`, `get_active_problems`. Provenance traversal (originating prescription → encounter → indication) is composed by the model from these tools, not via a dedicated `find_med_by_name` / `get_medication_history` / `get_encounter_detail` / `get_problem_history` tool — those names appeared in the planning sketch but were never built.
- Verification: every cited id must re-resolve via `submit_final_answer`'s built-in re-fetch.

**Data sources (FHIR).** `MedicationRequest` (incl. history), `Encounter`, `Condition`, `Practitioner` (for prescriber attribution).

---

### UC-4 — Targeted lab-trend Q&A ("how has her A1C been doing?")

**Trigger / context.** Mid-visit or briefing follow-up. Dr. Chen has a **specific clinical question** about a **specific lab** — not "show me all labs," which is a chart view problem. Often follows UC-1 when the briefing surfaces an out-of-range value.

**Input phrasing.**
- "How has her A1C trended?"
- "Has her creatinine moved since we started the lisinopril?"
- "When was the last LDL and what was it?"

**Output shape.** Compact narrative + minimal data:
- The most recent value with date and reference range.
- Direction over the last 3–6 measurements (worsening / stable / improving) with the actual values.
- A single-line clinical context tie-in *only when chart-grounded*: e.g., "creatinine has risen from 0.9 → 1.2 over the 8 months since lisinopril was started 2025-08 [ref: MedicationRequest/...]." No interpretation beyond what is grounded.
- Citations on every value (`Observation/id`).

**Why an agent (vs. a chart's lab-trend graph).**
- The chart's lab module shows *all labs ever, all the time*. Dr. Chen wants the answer to **one question** and wants it phrased in clinical language, not as a graph she has to interpret.
- The "tie the trend to a med start date" synthesis is a multi-resource reasoning step (`Observation` × `MedicationRequest`) — graph views can't do this.
- Drilldown is natural: "what was the value before we started the lisinopril?" — same conversation, one more FHIR call.
- **Defense vs. cutting this UC:** the skeleton noted that "abnormal lab trends across the panel" is dashboard-shaped. That version *is* cut. This UC is **patient-and-question-scoped**, which is agent-shaped: one patient, one specific clinical question, multi-turn drilldown.

**Guardrails / refusals.**
- Will not predict future values or recommend dose changes.
- If asked "is this concerning?" — surfaces the reference range and the trend, defers the clinical judgment ("value is above the reference range and has trended upward over X months; clinical significance is your call").
- Refuses to compare against population norms beyond the lab's reference range.

**Success criteria.**
- ≤ 3 s for the first answer (cache-served `get_recent_labs` is hot from briefing).
- Every numeric value cites an `Observation/id`. No uncited numbers in the response.
- Eval includes the "tie trend to med start date" case across at least 5 synthetic patients.

**Capabilities implied.**
- `get_recent_labs`, `get_lab_trend(loinc_code)`, `get_active_medications`. The "tie trend to med start date" synthesis composes `get_lab_trend` + `get_active_medications` rather than going through a (never-built) `get_medication_history` tool.
- LOINC-aware tool (the agent must know that "A1C" → 4548-4 / 4549-2). System prompt + the LOINC map at `agent/src/clinical/loinc-map.ts` cover this for MVP.

**Data sources (FHIR).** `Observation` (lab category), `MedicationRequest`.

---

### UC-5 — Refill safety pre-check ("anything to worry about before I refill?")

**Trigger / context.** Patient is up for a chronic-med refill. Dr. Chen wants a fast safety pass before signing: is there a reason in this chart not to refill at the current dose?

**Input phrasing.**
- "Anything to flag before I refill her metformin?"
- "Safe to renew the warfarin at the current dose?"
- "Any reason not to keep her on the lisinopril?"

**Output shape.** A short pass with three buckets:
- **Likely safe** — same dose, recent monitoring labs in range, no recent ED/hospitalization for related cause. Cites the relevant labs and last encounter.
- **Worth checking** — monitoring lab is overdue (e.g., metformin without a recent eGFR), or trend is deteriorating but still in range. Cites the gap.
- **Flag** — a hard contraindication has appeared (e.g., new CKD stage incompatible with the drug, new allergy entry, recent hospitalization for related event). Cites the new resource.

If "Flag," the agent **does not say "do not refill"** — it surfaces the flag with citation and lets Dr. Chen decide.

**Why an agent (vs. a clinical decision support rule).**
- Refill safety mixes **structured data** (recent labs, allergies, CKD stage) with **unstructured context** (a recent hospitalization note saying "do not restart NSAIDs"). Pure CDS rules over structured data miss the unstructured half. The agent reads encounter notes via `DocumentReference` and surfaces the relevant phrase.
- The output is **scoped advice with evidence**, not a yes/no — exactly the conversational shape.
- **Refusal posture is non-trivial:** the agent must be willing to say "I have no monitoring lab in the last 6 months" rather than imply safety. UI checklists can't do this naturally; an agent can.

**Guardrails / refusals.**
- Never says "refill" or "do not refill." Surfaces evidence; clinician decides.
- Does not consider drug-drug interactions in MVP (deferred — needs a real interaction database, not in scope).
- If monitoring data is absent, says absent. Does not assume.

**Success criteria.**
- ≤ 5 s for the full safety pass on cache-warm context.
- Eval gate: on synthetic patients with a planted contraindication (new CKD, new allergy, recent related hospitalization), the agent flags it with the correct citation in ≥ 95% of cases.
- Eval gate: the agent never emits "safe to refill" as a directive — phrasing is observational.

**Capabilities implied.**
- `get_active_medications`, `get_recent_labs`, `get_allergies`, `get_recent_encounters`, `get_encounter_note`, `get_active_problems`. (No dedicated `get_encounter_detail` / `get_problem_history` tool — those planning names were never built; the model composes from the tools above.)
- Drug-class → monitoring-lab mapping (`agent/src/clinical/monitoring-map.ts`, ~20 chronic-disease drugs covered for MVP: metformin → eGFR, warfarin → INR, ACE-I → K + Cr, statin → LFTs, etc.).
- Verification re-fetch on every flagged item via `submit_final_answer`.

**Data sources (FHIR).** `MedicationRequest`, `Observation`, `AllergyIntolerance`, `Encounter`, `Condition`, `DocumentReference`.

---

## 3.5 Implemented vs deferred — use-case scoreboard

Snapshot of what's actually live on the Railway deployment as of 2026-05-03.
Sources: `agent/tests/smoke/`, `agent/tests/eval/`, manual verification on
https://openemr-production-2bd3.up.railway.app/.

| UC | Built | Live URL works | Smoke verifies | Notes |
|---|---|---|---|---|
| **UC-1 — Pre-visit briefing** | Yes | Yes | Yes — `agent/tests/smoke/clinic-flow.smoke.ts` step 1-2 (asserts a real briefing rendered for the prewarmed scheduled patient) | Briefing path goes through `agent/src/orchestrator/briefing.ts` + Redis L2 cache. Role-tailored prompt. Pre-warm window expanded to 3 h (`feat(prewarm,cache)`). Auto-renders for next-scheduled patient, no clinician input needed. |
| **UC-2 — Med ↔ problem reconciliation** | Partial | Partial — works ad-hoc through the chat input, no dedicated panel surface | No dedicated smoke; covered indirectly by Class B verifier exercises and the paraphrase smoke (`active-problems-paraphrase.smoke.ts`) | Reasoning works because the agent has both `get_active_problems` and `get_active_medications` tools and the system prompt scaffolds the cross-resource pass; output isn't a fixed structured shape, just a chat reply. |
| **UC-3 — Medication provenance** | Yes | Yes | Indirectly — `clinic-flow.smoke.ts` exercises drug-detail queries on switched patients | The model composes provenance traversal from the shipped tools (`get_active_medications`, `get_recent_encounters`, `get_encounter_note`); no dedicated `get_medication_history` / `get_encounter_detail` tool. Tested manually against Synthea patients. |
| **UC-4 — Targeted lab-trend Q&A** | Yes | Yes | Indirectly — same `clinic-flow.smoke.ts` covers lab queries; isolated lab-trend evals in `agent/tests/eval/orchestrator/cases/` | `get_lab_trend(loinc_code)` ships; LOINC mapping in the system prompt. Direct-fact lab queries land at ~3 s. |
| **UC-5 — Refill safety pre-check** | Partial | Partial — works ad-hoc through chat, no dedicated three-bucket render | No dedicated smoke; eval cases exist for monitoring-lab gap detection but no planted-contraindication harness | Tools all present (`get_active_medications`, `get_recent_labs`, `get_allergies`, `get_recent_encounters`). Drug-class → monitoring-lab table not yet codified — agent infers from prompt. |

Net: **UC-1 / UC-3 / UC-4 are the demo path** (and what the smoke covers
end-to-end). UC-2 / UC-5 are reachable through the same chat surface but lack
dedicated structured renders and dedicated smoke gates; the Class B verifier
covers their citation behaviour.

---

## 4. Use Cases Considered and Cut

Recording these so future scope-creep can be argued against, not relitigated.

| Cut UC | Why cut |
|---|---|
| Panel-level lab-trend dashboard ("which of today's patients have abnormal trends") | Dashboard-shaped. Better solved by a list/report view; conversational interface adds nothing. UC-4 is the patient-scoped, question-scoped version that *is* agent-shaped. |
| Discharge-readiness check | Hospitalist scenario, not PCP. Belongs to a different target user; the trigger pattern (rounding) is documented in `ARCHITECTURE.md` §4.8 but is out of MVP scope here. |
| Differential diagnosis from chief complaint | Crosses the licensed-clinician line. Output is a judgment, not evidence. Refusal posture should keep the agent on this side of that line. |
| Drug-drug interaction checking | Needs a real interaction database (First DataBank, Lexicomp, etc.). LLM-only DDI is unsafe. Deferred to a non-MVP rules layer. |
| Population health reporting ("how many of my diabetics are above goal") | Cross-patient, not per-patient. Requires `user/`-level scopes and a reporting surface; out of MVP user-context scope. |

---

## 5. Cross-cutting Requirements (architecture must satisfy)

These are the requirements `ARCHITECTURE.md` is responsible for meeting. They are
**derived from the use cases above**, not invented separately. The status column
records the as-built state and points at the file(s) where the requirement lives.

| Requirement | Source | Architecture reference | Status |
|---|---|---|---|
| First useful output ≤ 3 s; pre-rendered briefing ≤ 200 ms | UC-1 | §4.9, §4.2 | **[partial]** Cache hit <2 s; cold render 6-8 s. We kept the briefing as a real LLM call gated on L2 cache, not a pre-rendered prose blob. `agent/src/orchestrator/briefing.ts`. |
| Every clinical claim cites a FHIR `resource.id`; verification re-fetches the cited resource | All UCs | §4.4, §5 | **[implemented]** Per-citation verifier (Class A field equality, Class B semantic judge with paraphrase routing, Class C dose-rule engine), batched into one judge call per reply. `agent/src/verify/`. |
| Per-patient cache keying with read-time ACL gate | All UCs | §4.2 + §2.2.2 | **[implemented]** ACL gate trusts the HMAC session, refuses to probe FHIR with non-FHIR bearers (`b5abbc5a3`). |
| Read-only by construction | All UCs | §2.2.1 | **[implemented]** Tool catalogue in `agent/src/tools/` is read-only; system token requested with read scopes only. |
| Patient-context launch | All UCs | §3.1 | **[implemented, shape changed]** Shipped as HMAC identity JWT + in-panel patient picker, not SMART EHR launch. See §8. |
| Multi-turn conversational state across follow-ups | UC-1 → drilldowns | §2 Layer 1 | **[implemented]** History persisted in the loop runner; patient-switch resets context (`b5abbc5a3`). |
| Resource-reference traversal in tools | UC-3 | §2.2 | **[implemented]** All listed tools in `agent/src/tools/`; the 6 patient-scoped fetches are parallelized (`40e98dbcc`). |
| Refusal posture: evidence over judgment | All UCs (esp. UC-2, UC-5) | §5.4a, §5.4b | **[implemented]** `agent/src/verify/recommendation-detector.ts` flags directive language; Option B loop forces `submit_final_answer` + one revision + hard refusal (`agent/src/orchestrator/loop-runner.ts`). |
| Synthea demo data covers all five UCs end-to-end | Demo / eval | §4.8 | **[implemented]** Seed ships 33 Synthea patients; schedule extender keeps `dr_chen` covered 24 h/day on Railway. |

---

## 6. Tracing Rule

Per the case study (Stage 5): **every agent capability built must point to a use
case here.** If `ARCHITECTURE.md` introduces a tool, a cache key, a verification
rule, or a prompt construct that does not map to UC-1 through UC-5 above, it
should be cut or a new UC should be added with the same defenses (input
phrasing, output shape, why-agent, guardrails, success criteria).

**As built — observability:** every chat turn surfaces in **Langfuse v3
self-hosted on Railway** (5 services: web, worker, postgres, clickhouse, redis,
minio — chosen over Langfuse Cloud to keep PHI inside the VPC). Each trace
records:

- The orchestrator generation (cost, model, prompt + completion tokens).
- Each tool call as a child span with arguments and result size.
- The verifier as `verify.class-b.batch` with `batchSize`, pass count, and
  `durationMs` (`agent/src/verify/verifier.ts` `wrapClassBBatch`). One
  judge LLM call per chat reply, regardless of citation count.
- Per-trace sample rate is configurable (`a75dfdd16 feat(observability)`).

Measured per-turn cost from the Langfuse export: **~$0.0136 per chat turn**
(orchestrator + batched judge), **~$0.006 per cold briefing** — see `COSTS.md`
for the full breakdown.

The tool inventory in `ARCHITECTURE.md` §2.2 and §4.3 was reconciled against
`agent/src/tools/` on 2026-05-03 — both lists now reflect the as-built tools
(`get_patient_summary`, `get_active_problems`, `get_active_medications`,
`get_recent_labs`, `get_lab_trend`, `get_recent_encounters`,
`get_encounter_note`, `get_allergies`, `submit_final_answer`). Re-check on
every architecture change.

---

## 7. Out of Scope (MVP)

- Patient-portal-facing variant. Clinician-only per `ARCHITECTURE.md` §4.7.1.
  *Still cut.*
- ED and hospitalist trigger patterns. The pre-warm worker scans
  appointments + active encounters only — there is no
  patient-registration event listener and no admission-event listener.
  ED resident ("warm the chart the moment a walk-in is registered") and
  hospitalist ("warm overnight admissions before rounds") would each
  require a new trigger source plumbed into `agent/src/prewarm/`
  alongside the existing `panel-scanner`. Not built in MVP.
- Write-back into the chart (orders, notes, problem-list edits). Architecturally
  forbidden in §2.2.1. *Still cut.*
- Multi-patient queries. Out of patient-context launch scope. *Still cut.*
- Drug-drug interaction reasoning. Needs a real interaction database. *Still cut.*
- Differential diagnosis / treatment recommendation. Crosses the clinical-
  judgment line. *Still cut.*
- **Public SMART app marketplace integration.** The `smart-launch.php` endpoint
  exists as a workaround for the dev-passgrant OAuth client (so a SMART iframe
  can hand off to the HMAC-minted panel) but the agent is **not** a registered
  app on any SMART-on-FHIR app gallery. Cut for MVP; re-add when the public
  client-credentials flow is wired.
- **Modernizing the existing PHP demographics dashboard.** *Refined on
  `dev`:* the modern dashboard ships as a **coexisting** Next.js SPA
  surface (Q12), NOT as a replacement for the PHP dashboard. The
  classic `interface/patient_file/summary/demographics.php` view is
  unchanged on `dev`; the new SPA is reached via Misc → Modern
  Dashboard or the in-page "Open in Modern Dashboard" button. See
  [`PATIENT_DASHBOARD_MIGRATION.md`](./PATIENT_DASHBOARD_MIGRATION.md)
  §2 for the coexistence-vs-replacement rationale.

---

## 8. What changed during build

The canonical "the doc says X but the code does Y" reconciler.

- **Auth: SMART EHR launch → HMAC identity JWT.** §2.4 originally planned a
  SMART launch token. Shipped as an HMAC-SHA256 JWT minted by `tab.php`
  (`mintAgentToken()`), with the agent swapping it for a SMART Backend Services
  system token at FHIR-fetch time. Reason: OpenEMR's introspect endpoint
  requires a `client_assertion` JWT for `client_credentials` clients, and the
  earlier password-grant iteration broke the moment a user changed their
  password. Commits: `52d2b59cb`, `4081dccb6`.
- **Class B verifier broadened to cover paraphrased display fields.** Class A's
  strict field equality was rejecting sane LLM paraphrases of
  `code.coding[0].display` and dropping ~4 of 15 problems on list-shaped
  queries. Routed those through the Class B semantic judge (`60a489cb1`).
- **Verifier judge calls batched into 1 LLM call per chat reply.** Was N=10+
  for a list answer; now one batched call emitted as `verify.class-b.batch`
  in Langfuse. ~$0.007 saved per turn; end-to-end latency 16.8 s → 10.4 s
  on the list-query case (`44a208fbb`).
- **Option B orchestrator: force `submit_final_answer` + one revision + hard
  refusal.** Loop runner forces every reply through the tool, gives one
  revision attempt on verifier failure, then emits a clean refusal final on a
  second skip. Reason: prose-only replies bypassed the verifier entirely
  (`6524ec889`).
- **Langfuse v3 self-hosted on Railway (not Cloud).** 5-service stack to keep
  PHI inside the VPC. Trade-off: ~$30-50/mo OPEX vs zero infra burden on
  Cloud (`bdaa5b160`).
- **`openemr/openemr:latest` base image is older than our fork's `master`.**
  Several modern src/ APIs we depend on (`OEGlobalsBag::getWebRoot`,
  `SessionWrapperFactory::getActiveSession`, `Bootstrap::getKernel`) are not
  present. Added defensive `method_exists()` / `class_exists()` fallbacks in
  `tab.php`, `Bootstrap.php`, `smart-launch.php` so the panel works on both
  the old image and HEAD (`c13eb15e3`, `52914be28`, `ebc7609dd`, `11430046f`).
- **Auto-pinned next-scheduled patient + 24h schedule extender.** §2.1
  assumed the schedule view auto-opens charts. We didn't ship that; instead
  the panel itself queries `?action=next-scheduled` on mount and pins. The
  schedule extender (`deploy/seed/extend-overnight-schedule.sh`) keeps
  `dr_chen` covered 24/7 through 2026-05-22 so the demo runs out of hours.
- **Citation links dropped from rendered prose.** Citations still required by
  the verifier and still travel with each claim; just hidden in the UI render
  (`041f4f91f`).
- **6 patient-scoped FHIR fetches parallelized.** Material contributor to the
  cold-briefing 6-8 s number (`40e98dbcc`).

### What changed during build — `dev` additions (Q5–Q12, 2026-05-07 → 2026-05-10)

These landed AFTER the master `281a74a09` snapshot the section above
captured. Each is now reachable from current `master` (`cafb6a5fb`)
since MR !5 + MR !7 promoted the dev work.

- **Citations always attached + inline marker substitution** (Q5
  `421807780`). The supervisor's draft path now synthesizes a
  `Guideline/unsourced` stub for every `[claim:N]` marker the LLM
  couldn't ground (so the response is never citation-less), and a
  helper at `agent/src/orchestrator/marker-substitution.ts` rewrites
  the markers into inline `*(LABEL)*` text in the user-visible
  prose. citations[] still travels on the wire unchanged.
- **Citation continuity across page refresh + chat citation chip
  bbox overlays** (Q9 `e1a071ca7`). The citation-wire helper
  (`agent/src/orchestrator/citation-wire.ts`) carries
  `bbox: { page, x, y, width, height }` on document-source citations;
  panel.js's chat-modal handler renders the layer using the **stored**
  bbox payload — no VLM re-call. The supervisor backfills the bbox
  from the persisted `pending_extraction.extraction_json.fields[].bbox`
  before the citation reaches the user.
- **Bbox overlays in the review modal** (Q8 `f1ca69521`). z-index +
  isolation fix so the `.bbox-overlay-layer` paints above the PDF
  `<embed>` instead of behind it.
- **Three-tier extraction cache live on the chat-time read path**
  (Q7 — `802f69f93` RED smoke + `3c5b4a203` tier-3 VLM cold path +
  `35a2070a3` tier-2 DB lookup). `/extraction/session` now walks
  Redis → `pending_extraction` DB cache → VLM cold path on the
  Document bytes. `intake_extractor` span carries `tier`, `cold_path`,
  `cold_path_outcome`, `cold_path_reason` so a grader can see which
  branch fired.
- **Modern Patient Dashboard SPA** (Q12, surprise challenge; 10
  slices, 2026-05-10). Coexisting Next.js SPA at
  `interface/modules/custom_modules/oe-module-modern-dashboard/`.
  Two entry points: top menu **Misc → Modern Dashboard** and an
  in-page "Open in Modern Dashboard" button on demographics that
  deep-links straight to `/patient/?id=<fhir-uuid>` (PHP listener
  resolves pid → uuid via `patient_data.uuid`). Real OAuth2 PKCE
  (no dev-mode), single-origin (no self-signed cert warning),
  active-patient pinned atop the picker, 5-row preview per card with
  an Expand toggle, per-card Edit buttons that hand off via
  `top.navigateTab(...)` to the classic OpenEMR edit pages, and a
  Langfuse trace per page mount with `spa.fhir.*.read|search` +
  `spa.auth.token.oauth` + `spa.card.*` spans on `/spa-trace`.
  ACL gate `['patients', 'demo']`. **Q21** (bypass the OAuth login
  when the clinician is already in an OpenEMR session) is a
  documented TODO — see `memory-bank/queue.md`.

### §3.6 Modern Dashboard interaction model (added on `dev`)

The modern dashboard is a clinician-facing read-only patient view
that **coexists** with the classic PHP demographics page. It does
NOT replace UC-1 through UC-5 (those still live in the chat panel
and the briefing endpoint). Interaction model:

1. Clinician clicks **Misc → Modern Dashboard** OR the "Open in
   Modern Dashboard" button on the patient demographics page.
2. SPA bounces through OAuth PKCE (one login per browser session;
   subsequent SPA loads reuse the OAuth provider session).
3. Picker lists all patients via `Patient?_count=50`. If the
   OpenEMR session has an active pid, that patient is pinned atop
   the list with a yellow indicator.
4. Click a row → `/patient/?id=<fhir-uuid>`. Header renders Patient
   resource (name, DOB, sex, MRN, active). Six cards mount below:
   Allergies, Problems, Medications (active MedicationRequest),
   Prescriptions (full MedicationRequest), CareTeam, Encounters.
5. Each card collapsed to first 5 rows by default; a "Show all (N)"
   toggle expands. Each card carries an **Edit** button that
   hands off to the classic OpenEMR edit page (e.g.,
   `stats_full.php?category=allergy`) via `top.navigateTab(...)` so
   the user lands in the OpenEMR patient frame.
6. The patient header has an **Ask Co-Pilot** button when an OpenEMR
   `pid` is in scope: hidden iframe sets the session pid, then
   `navigateTab(...)` opens the existing co-pilot panel pinned to
   the same patient.

This flow is distinct from UC-1..UC-5: the dashboard is a
**read-only chart preview**, not a clinical-judgment tool. No
citations, no LLM calls, no verifier — just FHIR reads with
per-call observability. See [`PATIENT_DASHBOARD_MIGRATION.md`](./PATIENT_DASHBOARD_MIGRATION.md)
for the framework choice and tradeoff discussion.
