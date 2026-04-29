# Users & Use Cases — AgentForge Clinical Co-Pilot

> **Status:** Submission-ready. Target user, workflow, and MVP use cases finalized.
> **Owner:** bryannalarcon@gmail.com
> **Date:** 2026-04-28 (started 2026-04-27)
> **Companion doc:** `ARCHITECTURE.md` — every capability there must trace back to a use case in §3 here.

---

## 1. Target User

**Dr. M., a primary care physician (internal medicine) running a 20-patient outpatient day.**

Mid-career PCP at a community clinic. Schedule is built in 15-minute slots: a mix of scheduled follow-ups for chronic-disease patients (hypertension, type-2 diabetes, CHF, hyperlipidemia, COPD) and a smaller number of acute / new-complaint visits. About 60–70% of the panel is known to her; the remainder are covered-for or new-to-clinic. She reviews charts in the **~90 seconds between rooms** — the time it takes to leave one exam room, glance at the next chart on her workstation, and walk to the next door. Risk tolerance is moderate-conservative: she will act on agent output that is verifiable against the chart, but will not accept synthesis that cannot be traced to a specific encounter, lab, problem, or medication record. She values speed, but **a wrong answer costs more than a slow one** — the agent must refuse rather than guess.

### Why this persona (vs. ED resident or hospitalist)
- **Demo-data fit.** The Synthea bundles we imported are multi-decade longitudinal outpatient records (`Encounter.class = AMB`). They model exactly this scenario; ED triage timestamps and inpatient rounding events are not in the data and would have to be synthesized.
- **Architecture fit.** The rolling pre-warming pipeline (`ARCHITECTURE.md` §4.2, §4.8, §4.9) feeds off the appointment schedule for the PCP case as its primary trigger; ED registration and hospitalist admission events are additional triggers feeding the same worker. PCP is the canonical case; ED and hospitalist are generalizations of the same panel abstraction (§4.8).
- **Strong "agent > UI" defense.** A PCP between rooms is the case study's stated 90-second scenario. The questions she asks are open-ended, multi-turn, and synthesis-heavy — exactly where a chat surface beats a dashboard.
- **Latency budget is real.** A hospitalist rounding for two hours has time to navigate tabs; a PCP between rooms does not.

---

## 2. Workflow

### 2.1 The 30 seconds before the agent is opened

Dr. M. has just walked out of room 4 (a 10-minute hypertension follow-up that ran 14 minutes). She is walking down the hall toward room 5. Her workstation has OpenEMR open with the patient summary screen for her **next** patient, Mrs. R., already loaded — the schedule view auto-opens charts as appointments approach. The agent panel is docked to the right of the chart (embedded panel; same SMART launch as the chart, so the agent already has Mrs. R.'s patient context).

She has roughly 60–90 seconds between sitting down and the patient being roomed. What she needs in that window is **not** the chart — she will read the chart in front of the patient. What she needs is *orientation*: what's changed since last time, what was outstanding, what should drive the visit.

### 2.2 What she needs from the first interaction
- A **scoped, opinionated briefing** in 3–10 seconds, not a summary of the entire chart.
- The briefing must be **specific to this patient's reason for today's visit** (annual physical vs. diabetes follow-up vs. acute back pain produce very different briefings).
- It must surface **change-since-last-visit**: new labs, new meds, new problems, last visit's outstanding action items.
- Every claim must be traceable to a specific FHIR resource so she can pull it up in the chart if she wants to verify.

### 2.3 What she does with the output
- **Most common:** glances, internalizes, walks into the room. No follow-up.
- **Sometimes:** asks a clarifying question ("when did the A1C start trending up?", "what was the indication for the gabapentin?"). These are **drilldowns**, not new questions — they presuppose the briefing.
- **Occasionally:** discovers something the briefing surfaced that warrants a chart action (medication safety question, missing follow-up). She switches to the chart, takes the action, returns to the visit flow.

### 2.4 Hard constraints the agent must respect
| Constraint | Implication |
|---|---|
| 90-second visit budget | First useful output ≤ 3 s. Follow-ups ≤ 5 s. |
| She trusts the chart, not the agent | Every claim must cite a FHIR `resource.id`; unverifiable claims must be dropped or flagged. |
| Read-only by clinical convention | Agent must not write to the chart. (Enforced architecturally — `ARCHITECTURE.md` §2.2.1.) |
| She is the licensed clinician | Agent must not give a diagnosis or a treatment recommendation as a first-class output; it must surface evidence and defer the judgment. |
| Patient-context launch | The agent has access to **this patient only**, scoped by the SMART launch token. It cannot see other patients on the schedule unless she explicitly switches charts. |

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
- **Multi-turn is the value-add:** the briefing is the entry point, and Dr. M. can drill down (UC-3, UC-4) without re-establishing context.

**Guardrails / refusals.**
- No diagnosis, no treatment recommendation. Surface evidence, not judgment.
- If a cited resource cannot be re-fetched on verification, the line is dropped (silent) with a count shown ("2 items hidden — verification failed").
- Briefing is generated under the user's token; cannot mix in data from another patient.

**Success criteria.**
- Time-to-first-token ≤ 200 ms (briefing is pre-rendered prose; this is a Redis read).
- 100% of clinical claims carry a FHIR `resource.id` citation.
- Verification re-fetch succeeds on ≥ 95% of cited claims (target; eval driven).
- In informal walk-through: PCP can act on the briefing without opening the chart in ≥ 70% of routine follow-ups.

**Capabilities implied.**
- Pre-summarization pipeline (`ARCHITECTURE.md` §4.9 stage 2).
- `get_patient_summary`, `get_active_problems`, `get_active_medications`, `get_recent_labs`, `get_recent_encounters`, `get_allergies`.
- Verification re-fetch via `get_resource_by_id`.
- Specialty / reason-for-visit injection in the system prompt.

**Data sources (FHIR).** `Patient`, `Condition`, `MedicationRequest`, `Observation` (lab category), `Encounter`, `AllergyIntolerance`, `Appointment`.

---

### UC-2 — Medication ↔ problem reconciliation ("does this list make sense?")

**Trigger / context.** Mid-visit or pre-visit. Dr. M. wants to know whether the medication list and the problem list are internally consistent — orphan meds (drug present, no matching indication on the problem list) or untreated problems (chronic problem with no matching first-line therapy).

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
- `get_active_problems`, `get_active_medications`, `get_medication_history`, `get_encounter_detail`.
- Specialty/clinical-knowledge prompt scaffolding (drug class ↔ indication intuition).

**Data sources (FHIR).** `Condition`, `MedicationRequest`, `Encounter`, `DocumentReference` (for note text if available).

---

### UC-3 — Medication provenance ("why is this patient on X?")

**Trigger / context.** Dr. M. sees a medication on the active list and does not recognize the indication — either a drug she didn't start, or one she started years ago and has forgotten the context for. Often follows UC-2 ("you flagged gabapentin as orphan — why is she on it?").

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
- `find_med_by_name`, `get_medication_history`, `get_encounter_detail`, `get_problem_history`.
- Verification: every cited id must re-resolve.

**Data sources (FHIR).** `MedicationRequest` (incl. history), `Encounter`, `Condition`, `Practitioner` (for prescriber attribution).

---

### UC-4 — Targeted lab-trend Q&A ("how has her A1C been doing?")

**Trigger / context.** Mid-visit or briefing follow-up. Dr. M. has a **specific clinical question** about a **specific lab** — not "show me all labs," which is a chart view problem. Often follows UC-1 when the briefing surfaces an out-of-range value.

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
- The chart's lab module shows *all labs ever, all the time*. Dr. M. wants the answer to **one question** and wants it phrased in clinical language, not as a graph she has to interpret.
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
- `get_recent_labs`, `get_lab_trend(loinc_code)`, `get_medication_history`.
- LOINC-aware tool (the agent must know that "A1C" → 4548-4 / 4549-2). System prompt or a small hand-coded mapping is sufficient for MVP.

**Data sources (FHIR).** `Observation` (lab category), `MedicationRequest`.

---

### UC-5 — Refill safety pre-check ("anything to worry about before I refill?")

**Trigger / context.** Patient is up for a chronic-med refill. Dr. M. wants a fast safety pass before signing: is there a reason in this chart not to refill at the current dose?

**Input phrasing.**
- "Anything to flag before I refill her metformin?"
- "Safe to renew the warfarin at the current dose?"
- "Any reason not to keep her on the lisinopril?"

**Output shape.** A short pass with three buckets:
- **Likely safe** — same dose, recent monitoring labs in range, no recent ED/hospitalization for related cause. Cites the relevant labs and last encounter.
- **Worth checking** — monitoring lab is overdue (e.g., metformin without a recent eGFR), or trend is deteriorating but still in range. Cites the gap.
- **Flag** — a hard contraindication has appeared (e.g., new CKD stage incompatible with the drug, new allergy entry, recent hospitalization for related event). Cites the new resource.

If "Flag," the agent **does not say "do not refill"** — it surfaces the flag with citation and lets Dr. M. decide.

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
- `get_active_medications`, `get_recent_labs`, `get_allergies`, `get_recent_encounters`, `get_encounter_detail`, `get_problem_history`.
- Drug-class → monitoring-lab mapping (small hand-coded table sufficient for MVP: metformin → eGFR, warfarin → INR, ACE-I → K + Cr, statin → LFTs, etc.).
- Verification re-fetch on every flagged item.

**Data sources (FHIR).** `MedicationRequest`, `Observation`, `AllergyIntolerance`, `Encounter`, `Condition`, `DocumentReference`.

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

These are the requirements `ARCHITECTURE.md` is responsible for meeting. They are **derived from the use cases above**, not invented separately.

| Requirement | Source | Architecture reference |
|---|---|---|
| First useful output ≤ 3 s; pre-rendered briefing ≤ 200 ms | UC-1 | §4.9 (pre-summarize stage), §4.2 (Redis cache) |
| Every clinical claim cites a FHIR `resource.id`; verification re-fetches the cited resource | All UCs | §4.4, §5 (Verification Layer) |
| Per-patient cache keying with read-time ACL gate (no cross-user leakage) | All UCs | §4.2 (`bundle:{site}:{patientId}`) + §2.2.2 (ACL gate) |
| Read-only by construction (scope + HTTP allowlist + no write tools) | All UCs (clinical-safety constraint) | §2.2.1 |
| Patient-context launch (SMART) — agent sees only the launched patient | All UCs | §3.1 |
| Multi-turn conversational state across follow-ups | UC-1 → UC-3, UC-4, UC-5 drilldowns | §2 Layer 1 |
| Resource-reference traversal in tools (e.g., MedicationRequest → Encounter → Condition) | UC-3 | §2.2 (`get_resource_by_id`, `get_medication_history`) |
| Refusal posture: agent surfaces evidence, not clinical judgment | All UCs (esp. UC-2, UC-5) | §5.4a (codified system-prompt invariants) + §5.4b (DDI-specific defense) |
| Synthea demo data covers all five UCs end-to-end | Demo / eval | §4.8 honest caveat (outpatient-shaped data is correct for this user) |

---

## 6. Tracing Rule

Per the case study (Stage 5): **every agent capability built must point to a use case here.** If `ARCHITECTURE.md` introduces a tool, a cache key, a verification rule, or a prompt construct that does not map to UC-1 through UC-5 above, it should be cut or a new UC should be added with the same defenses (input phrasing, output shape, why-agent, guardrails, success criteria).

The tool inventory in `ARCHITECTURE.md` §2.2 and §4.3 is currently consistent with this list. Re-check on every architecture change.

---

## 7. Out of Scope (MVP)

- Patient-portal-facing variant. Clinician-only per `ARCHITECTURE.md` §4.7.1.
- ED and hospitalist trigger patterns. Designed-for in §4.8 but not demoed here.
- Write-back into the chart (orders, notes, problem-list edits). Architecturally forbidden in §2.2.1.
- Multi-patient queries. Out of patient-context launch scope.
- Drug-drug interaction reasoning. Needs a real interaction database.
- Differential diagnosis / treatment recommendation. Crosses the clinical-judgment line.
