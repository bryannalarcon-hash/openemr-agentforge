# Architecture — AgentForge Clinical Co-Pilot

> **Status:** As-built. Updated 2026-05-03 after end-to-end Railway deployment.
> Where the planning text and the shipped system diverged, the as-built shape
> is described in present tense; deferred items are flagged. See §10 for the
> consolidated planned-vs-built diff.
> **Owner:** bryannalarcon@gmail.com
> **Date started:** 2026-04-27 · **Build-aligned:** 2026-05-03
> **Live deployment:** OpenEMR `https://openemr-production-2bd3.up.railway.app/`,
> agent `https://agent-production-23fe.up.railway.app/`, Langfuse
> `https://langfuse-production-90be.up.railway.app/`.

---

## Executive Summary

*(~500 words. Detail in §§1–10 below.)*

The Clinical Co-Pilot is a **read-only, multi-turn AI agent** embedded in the
OpenEMR patient chart as a custom-module panel (`oe-module-clinical-copilot`)
that talks to a Node.js + TypeScript sidecar reasoning over Anthropic Haiku
4.5. **Ten services run in production on Railway**: `openemr`, `agent`,
`MySQL`, `Redis`, `Postgres`, plus the five-service Langfuse v3 stack
(`langfuse`, `langfuse-worker`, `langfuse-clickhouse`, `langfuse-minio`,
`langfuse-redis`). Local development reproduces the planning-stage six-service
shape via `bash deploy/install-local.sh` (~90 s on a warm cache). Anthropic is
the only PHI egress and is covered by the case-study BAA assumption.

**Three layers, all shipped.** (1) **Orchestration** — Anthropic SDK direct,
multi-turn tool-use loop terminated by an explicit `submit_final_answer` tool
with structured `Citation[]` output. The loop enforces *Option B SFA*: every
reply must arrive through `submit_final_answer`; an `end_turn` without it
triggers one revision round, then a hard refusal rather than shipping
unverified prose (commit `6524ec889`, `agent/src/orchestrator/loop-runner.ts`).
LoopGuard catches repetition and cycles; defensive ceiling at 12 rounds.
(2) **Tools** — read-only by construction (OAuth `*.read` scopes + HTTP-client
GET/HEAD allowlist + empty write-tool surface). Authorization gate runs as the
*first* step of every request. (3) **Data** — FHIR R4 only, system tokens minted
via SMART Backend Services (JWT-asserted `client_credentials`,
`agent/src/fhir/`).

**HMAC JWT bridge replaces password-grant for user identity** (commit
`52d2b59cb`). `tab.php` is already inside an authenticated OpenEMR session, so
it mints `{iss:openemr, aud:agent, sub:<uuid>, role, exp}` signed with a
shared `AGENT_HMAC_SECRET`. The agent verifies the HMAC and trusts the `sub`.
This eliminates the password round-trip the planning doc required and works
across SSO/LDAP. When HMAC mode is active, the agent skips its per-request
FHIR ACL probe (`trustingAclResolver`) — PHP's session is already the
authorization boundary — and falls back to the legacy `Patient/{id}` probe
when `AGENT_HMAC_SECRET` is unset.

**Verification — three-class dispatcher with batched Class B.** A
recommendation detector runs first; if any cited claim reads as prescriptive
("should," "recommend," "consider starting"), every claim auto-fails with
`prescriptive_language` and the model gets one revision. Surviving citations
route by class: A (literal field equality), B (LLM judge for paraphrased
displays + multi-resource derivations + bare/no-field citations — commit
`60a489cb1` routes display-shaped fields here automatically), C (rule engine
for max-dose claims). **Class B is batched** — one LLM judge call per chat
adjudicates every Class B citation in the answer (commit `44a208fbb`),
collapsing N sequential judge calls into 1 (~10× cost cut on list answers,
$0.007 → ~$0.0007 per query).

**Cache + prewarm + SSE.** Two-layer Redis cache (per-patient FHIR bundle,
per-(user,patient,appt) summary). Rolling prewarm worker scans the next-hour
appointment window every 30–60 s, pre-rendering briefings out of band. Layer-2
hits serve the chart-open briefing in ≤200 ms with zero LLM call. SSE
keep-alive (10 s comments, commit `4c4fe4cae`) prevents the long-chat path
from dying behind Railway's idle proxy.

**Observability.** Langfuse v3 self-hosted (5 services) on Railway with
headless `LANGFUSE_INIT_*` bootstrap (commit `bdaa5b160`) — no UI signup,
key material seeded at first boot. Per-trace sample rate
(`LANGFUSE_SAMPLE_RATE`, default 1.0) for cost control at scale. PHI scrubber
guards every attribute write; judge LLM calls now record as nested
generations under the chat trace so cost telemetry is complete.

**Tradeoffs taken explicitly:** Haiku 4.5 over Sonnet (3–5× cheaper, sufficient
for chart-grounded answers per `COSTS.md` measurements); 3–15 s typical chat
latency over sub-second (verification re-fetches dominate, deemed worth it for
trust); manual Bootstrap path on Railway (18 documented Known Issues in
`deploy/RAILWAY.md`); demo-only seed-key drift fixed by shipping seed-matching
drive keys (commit `7b1a37ca6`) rather than rotating per-deploy. The
load-bearing decisions where mistakes would still be costly: per-patient cache
keying with explicit ACL gate, FHIR-only data access, tool-based loop
termination with inline verification, rolling (not surge) prewarm.

---

## 1. System Topology

### 1.1 Live Railway map (as built, 10 services)

```
┌──────────────────────────────────────────────────────────────────┐
│                         Browser (Clinician)                       │
│  OpenEMR chart + embedded Co-Pilot panel (custom-module iframe)   │
└─────────────────┬────────────────────────────┬────────────────────┘
                  │ session cookie             │ HMAC JWT (15 min)
                  ▼                            ▼
        ┌────────────────────┐      ┌──────────────────────┐
        │  openemr (PHP)     │      │  agent (Node + TS)   │
        │  tab.php mints HMAC│ FHIR │  Anthropic SDK       │
        │  oauth2/registr.   │ HTTPS│  Tool layer          │
        │  FHIR R4 routes    │◄─────┤  3-class verifier    │
        └────┬───────────────┘      └──┬─────────┬─────────┘
             │                         │         │
             ▼                         ▼         ▼
        ┌────────┐                ┌────────┐ ┌──────────────┐
        │ MySQL  │                │ Redis  │ │ Anthropic    │
        │(plugin)│                │(plugin)│ │ Haiku 4.5    │
        └────────┘                └────────┘ └──────────────┘
                                       │
                                       ▼
   ┌──────────── Langfuse v3 self-host (5 services) ───────────┐
   │ langfuse (web) ─ langfuse-worker ─ langfuse-clickhouse    │
   │       │                                  │                 │
   │       └──→ Postgres (plugin) ←───────────┘                 │
   │ langfuse-redis (queue) ─ langfuse-minio (event blobs)      │
   └────────────────────────────────────────────────────────────┘
```

Services in production (`deploy/RAILWAY.md` Progress Log, 2026-05-03):

| Service | Source | Public? | Purpose |
|---|---|---|---|
| `openemr` | `Dockerfile` | yes | OpenEMR PHP app + Co-Pilot module |
| `agent` | `Dockerfile.agent` | yes | Node.js orchestrator + tool layer |
| `MySQL` | Railway plugin | no | OpenEMR database |
| `Redis` | Railway plugin | no | Agent cache + conversation state |
| `Postgres` | Railway plugin | no | Langfuse metadata DB |
| `langfuse` | Dockerfile (`langfuse/langfuse:latest`) | yes (UI) | Trace API + dashboard |
| `langfuse-worker` | Dockerfile (`langfuse/langfuse-worker:3`) | no | Async ingestion + scoring |
| `langfuse-clickhouse` | Dockerfile (`clickhouse-server:24.3-alpine`) | no | Trace + observation columnar store |
| `langfuse-redis` | Dockerfile (`redis:7-alpine`, `--requirepass` baked) | no | Langfuse queue |
| `langfuse-minio` | Dockerfile (`minio/minio:latest`, bucket-init baked) | no | Event-blob storage |

Trust boundary = every service above except Anthropic and the browser. Public
ingress only on `openemr`, `agent`, and the Langfuse `langfuse` UI.

### 1.2 Local-dev topology (planning-stage shape)

`bash deploy/install-local.sh --api-key=...` brings up the original 6-service
docker-compose (`openemr`, `mysql`, `redis`, `agent`, `langfuse`,
`langfuse-postgres`) in <90 s on a warm cache. The local stack predates the
Langfuse v3 split into worker/clickhouse/minio/redis — local Langfuse v2 still
fits the planning shape and is used for the smoke + eval suites.

---

## 2. Three-Layer Agent Architecture

### Layer 1 — Agent orchestration
- **Runtime: Node.js + TypeScript.** Matches OpenEMR's existing convention for sidecar microservices (`ccdaservice/` precedent). The repo has zero Python — introducing it would be a net cost (second language to maintain, second container baseline, second skillset for handoff).
- **Model:** Anthropic **Haiku 4.5** (`claude-haiku-4-5-20251001`) — `agent/src/config.ts:217`. Picked for cost+speed; measured per-turn cost is $0.0136 with batched verifier (`COSTS.md`), 3–5× cheaper than Sonnet would be on the same prompt. Sonnet remains a one-line override (`ANTHROPIC_MODEL` env) if eval shows degraded answer quality.
- **SDK:** Anthropic SDK directly (`@anthropic-ai/sdk`), wrapped by an observability middleware (`agent/src/observability/llm-middleware.ts`) so every `messages.create` lands as a Langfuse generation with input/output token counts.
- **LangGraph reserved for:** multi-step verification graph if the verifier grows beyond inline. Not adopted — the three-class dispatcher (§5) fits the SDK loop directly.
- **Loop shape (Option B SFA — built):** every reply must arrive through `submit_final_answer`. If the model returns `end_turn` without calling it (stop reason #9), the loop injects one revision reminder; a second skip yields a hard refusal rather than shipping unverified raw text (commit `6524ec889`, `agent/src/orchestrator/loop-runner.ts:256-413`). LoopGuard fires on repetition / cycles before the defensive `HARD_CEILING = 12` rounds. The planning text said `MAX_TOOL_ROUNDS=6`; the as-built ceiling is 12 because LoopGuard catches stuck-on-same-tool patterns earlier and clinical questions occasionally need 5–7 legitimate rounds (lab trend → encounter detail → encounter note → med history is already 4).
- **State:** Redis-keyed per conversation (`conv:{site}:{userId}:{patientId}:{appointmentId}`) so the agent service is horizontally scalable. The conversation-archive Postgres in the planning-stage diagram is **deferred** — for MVP the Redis sliding-window store + Langfuse traces cover the audit-reconstruction need, and adding a third DB to maintain wasn't worth it pre-pilot.
- **Multi-turn:** ships; SSE-streamed responses with 10 s keep-alive comments (commit `4c4fe4cae`) so long chats survive Railway's idle-proxy timeout.

### Layer 2 — Tool layer (authorization boundary)
- Each tool is a function that:
  1. Accepts the user's OAuth token (forwarded from the request).
  2. Constructs a single FHIR API call (or a small bounded set).
  3. Returns parsed FHIR resources.
- Tools never:
  - Construct SQL.
  - Bypass the OAuth token.
  - Read from another user's cache.
  - **Issue any HTTP method other than `GET` against the FHIR API.** This is a hard, code-level invariant — see §2.2.1 below. The tool runtime MUST refuse `POST`/`PUT`/`PATCH`/`DELETE` even if the LLM constructs a tool call that asks for one and even if the user's token happens to carry write scopes.

### 2.2.1 Read-only enforcement (defense-in-depth)

The agent's data access is **read-only by construction**, not by convention. Three layered enforcements:

1. **OAuth scope.** The agent's registered SMART client requests only `*.read` scopes (`patient/*.read`, `user/*.read`, `system/*.read`). It never requests `*.write` or `*.*`.
2. **HTTP-client allowlist.** The shared FHIR client used by every tool refuses any method other than `GET` and `HEAD`. A non-GET call throws before the network request is made.
3. **No write tools defined.** The tool registry exposes only retrieval tools (`get_*`, `find_*`, `search_*`). A "create encounter" or "update medication" tool simply does not exist for the LLM to call.

Why all three: even if a future scope misconfiguration grants writes, the HTTP client refuses; even if the HTTP client is bypassed, no write tool surface is exposed; even if a tool were added by mistake, the OAuth scope wouldn't authorize it. Any single layer failing should not produce a write. Same defense-in-depth logic motivates inheriting OpenEMR's ACL rather than reimplementing it.

Note: this is an *agent-layer* constraint, not a FHIR API constraint. OpenEMR's FHIR API does support writes for `Patient`/`Organization`/`Practitioner` (per the audit), and other systems integrating with OpenEMR may need them. The agent specifically refuses to use them.

### 2.2.2 Per-request authorization (the ACL gate — companion to §2.2.1)

The §2.2.1 walls prevent *writes*. A separate, fourth wall governs *reads* against patient data: the **read-time ACL gate**, enforced before any cache hit is served and before any FHIR call is made.

```
On every clinician request to the agent:
  1. AclGate.canView(userToken, patientId)  — calls OpenEMR's existing ACL check
        ├─ NO  → return 403; audit log records the denial; no cache touched.
        └─ YES → proceed.
  2. Serve from Layer 2 (rendered briefing) or Layer 1 (FHIR bundle) cache, OR fetch live.
  3. Verification re-fetches and follow-up tool calls all carry the user's token,
     so any FHIR-side ACL filtering applies the same as for any other OpenEMR client.
```

Why this matters with system-token pre-warming: Layer 1's `bundle:{site}:{patientId}` cache is populated by the pre-warm worker using a `system/*.read` token, which has broader access than any single clinician. Without the ACL gate, a clinician who *lacks* permission to view a given patient could trigger a cache serve for that patient (since the cache entry exists). The gate is the wall that catches this — see §3 for the OAuth grant-type design that creates this asymmetry, and §4.5 for the HIPAA implications.
- Tool inventory (as built, `agent/src/tools/`):
  - `get_patient_summary(patient_id)` → cached context bundle
  - `get_active_problems(patient_id)` → `Condition?clinical-status=active`
  - `get_active_medications(patient_id)` → `MedicationRequest?status=active`
  - `get_recent_labs(patient_id, days)` → `Observation?category=laboratory&date=ge...`
  - `get_lab_trend(patient_id, loinc_code)` → trend over time for one specific lab
  - `get_recent_encounters(patient_id, count)` → `Encounter?_sort=-date&_count=...`
  - `get_encounter_note(patient_id, encounter_id)` → unstructured note text via the encounter's `DocumentReference`
  - `get_allergies(patient_id)` → `AllergyIntolerance?patient=...`
  - `submit_final_answer(answer, citations[], confidence)` → terminal tool; the handler re-fetches each cited resource live before returning success (verification is built into this tool, not a separate `get_resource_by_id` tool)

### 2.3 Knowledge assets — small static maps the agent depends on

The tool layer is FHIR-pure, but a few **small clinical-knowledge artifacts** sit alongside it. Without them, several USERS.md UCs can't resolve at all (UC-4 needs to know "A1C" means LOINC `4548-4`; UC-5 needs to know metformin's monitoring lab is eGFR). These aren't FHIR resources — they're hand-curated mappings.

| Asset | Used by | Source | Where it lives | Versioning |
|---|---|---|---|---|
| **Lab name → LOINC map** | UC-4 (lab trend Q&A) | LOINC official tables, augmented with common synonyms ("A1C", "hemoglobin A1c", "HbA1c" → 4548-4) | TypeScript const in agent service (`src/clinical/loinc-map.ts`) | Git-versioned; reviewed annually against LOINC release. ~50 entries cover 90%+ of common labs in the UC list. |
| **Drug-class → monitoring-labs map** | UC-5 (refill safety pre-check) | FDA-published max doses + standard monitoring guidance per drug class (metformin → eGFR, warfarin → INR, ACE-I → K+Cr, statin → LFTs, etc.) | TypeScript const in agent service (`src/clinical/monitoring-map.ts`) | Git-versioned; ~20 entries for MVP cover the chronic-disease meds the demo will exercise. |
| **Drug-class → max safe dose** (Class C verification per §5) | §5 verification rule engine | FDA labels | Same TypeScript const file as monitoring-map | Annual review. |

**Why static TypeScript constants and not a terminology service?** At MVP scale these maps are tens-of-entries small; pulling them from an external terminology service (UMLS, RxNav) would add a dependency, an outage point, and latency for no benefit. **At scale** (10K+ users, 100s of drugs), they'd graduate to a proper terminology lookup against UMLS or a managed FHIR ValueSet — listed in §7 scaling tier 10K's "additions."

**Why hand-curated synonyms in the LOINC map?** Real clinicians say "A1C" not "Hemoglobin A1c [Mass/volume] in Blood by HPLC." The LOINC term database is exhaustive but not idiomatic. The map normalizes idiomatic input to canonical LOINC.

**Maintenance posture:** these files are versioned with the agent code; updates land via PR with a "clinical-review" label and require a clinician-reviewer sign-off (process-only for MVP; tooled later).

### Layer 3 — Data access (FHIR only)
- Base URL: `https://<deployed-host>/apis/default/fhir`
- Auth: OAuth2 bearer token, scopes typed to the user's role
- No direct MySQL access from the agent. No ORM layer. The audit and ACL story depends on this.

---

## 3. Authorization Model

### 3.1 HMAC JWT bridge (production path for user identity)

The shipped user-identity path is **not** OAuth password-grant; it's an HMAC
JWT bridge minted by `tab.php` inside the existing OpenEMR session
(commit `52d2b59cb`, `agent/src/main.ts:438-485` `buildHmacJwtValidator`).

**Why this replaces password-grant.** PHP server-side code that loads the
embedded panel is already inside an authenticated OpenEMR session —
`$_SESSION['authUser']` is the logged-in clinician. PHP can't ship the user's
plaintext password to mint an OAuth token (and shouldn't), so it instead
**signs an identity assertion** with a shared secret. The agent verifies the
HMAC and trusts the `sub` claim because only PHP holds the secret. This
works across SSO/LDAP/MFA — identity is derived from the active session, not
from a re-mintable credential. The original password-grant design was an
earlier iteration that broke as soon as the seed admin account
diverged from what the panel could replay; HMAC sidesteps the whole class.

**Wire format.** Tab.php signs `{iss:"openemr", aud:"agent", sub:<userUuid>,
role:<provider|nurse|admin>, exp:<now+15min>}` with HMAC-SHA256 against
`AGENT_HMAC_SECRET` (the same env var on both services, ≥32 random bytes).
The agent's `auth.validate` middleware verifies signature, `iss`, `aud`, and
`exp`, then surfaces `userId = sub` to the rest of the request.

**Auth-strategy fallback ladder** (resolved at startup,
`agent/src/main.ts:262-274`):

1. `AGENT_HMAC_SECRET` set → **HMAC mode** (production).
2. `OAUTH_DEV_BYPASS_INTROSPECT=true` → decode-but-don't-verify JWT (legacy
   local-dev path; back-compat for password-grant tests; slated for removal).
3. Otherwise → real OpenEMR `/oauth2/{site}/introspect` round-trip.

### 3.2 OAuth2 still in play — for system tokens (SMART Backend Services)

System-token mints (used by the prewarm worker and any agent-side fetch with
no user context) use **SMART Backend Services**: JWT-asserted
`client_credentials` grant with the agent's own RS384 key pair
(`agent/src/fhir/keys.ts`, commit `4081dccb6`). On boot the agent loads or
generates an EC keypair, exposes the public side at `/.well-known/jwks.json`,
and signs a `client_assertion` for every token mint. OpenEMR fetches the
JWKS once and verifies the assertion signature against it. The
`oauth_clients.jwks` column on the system-flow client points at the agent's
JWKS endpoint (`AGENT_KEYS_DIR=/tmp/agentforge-keys` because
`/etc/agentforge/keys` is non-writable by the node user — Known Issue #2 in
`deploy/RAILWAY.md`'s SMART Backend Services unblock list).

System scopes remain as planned: `system/Appointment.read`,
`system/Practitioner.read`, plus the patient-resource family
(`system/Patient.read`, `system/Condition.read`,
`system/MedicationRequest.read`, `system/Observation.read`,
`system/Encounter.read`, `system/AllergyIntolerance.read`,
`system/DocumentReference.read`).

### 3.3 ACL trust modes — HMAC bypasses the FHIR re-probe

The original §2.2.2 read-time ACL gate has two as-built resolvers
(`agent/src/cache/acl-gate.ts`, commit `b5abbc5a3`):

- **`trustingAclResolver`** (active when `AGENT_HMAC_SECRET` is set): the
  HMAC bearer is **not** a real FHIR token; OpenEMR's `/Patient/{id}` would
  401 it. PHP's session is the authorization boundary that already vetted the
  caller — the agent trusts the JWT identity and proceeds.
- **`httpAclResolver`** (active otherwise, legacy SMART path): probe
  `GET /Patient/{patientId}` with the user's bearer; success = ACL pass.

The trade-off is explicit: HMAC mode collapses the per-request ACL probe to
a JWT verify (~1 ms vs ~10 ms FHIR roundtrip) but moves the trust to
"PHP got the right user." Mitigation: the JWT carries a 15-min `exp`, the
secret rotates per-deploy, and tab.php is server-side code in the same
trust boundary as the FHIR server. For multi-tenant or external-client
scenarios, the legacy `httpAclResolver` path remains wired and is selected
by simply unsetting `AGENT_HMAC_SECRET`.

### 3.4 Why this still inherits OpenEMR's ACL

- For **system tokens** (prewarm), `system/*.read` scopes hit the FHIR layer
  and FHIR enforces the same ACL as any other client — the JWKS-based
  client-credentials path is just the spec'd way to authenticate the caller.
- For **user-context calls** in HMAC mode, the agent uses the system token
  to fetch FHIR (`agent/src/orchestrator/`, commit `7ea246f91`) — the user
  identity is the audit trail, the system identity is the authentication.
  This matches how the prewarm path already worked: the system token reads,
  the user identity is the attribution dimension.
- **Read-only by scope** still holds: the agent's clients only request
  `*.read`. Combined with the HTTP-client method allowlist and the empty
  write-tool surface (§2.2.1), the agent cannot mutate clinical data.

### 3.5 What the planning doc described (preserved for context)

The original §3.1 specified two-grant OAuth: SMART `authorization_code` for
clinician interactions, `client_credentials` for the prewarm worker. The
prewarm half shipped (now JWT-asserted, see §3.2). The clinician-foreground
half got replaced by the HMAC bridge after we hit two real problems with
authorization_code in an embedded-panel context: (a) the SMART consent dialog
fired on every chart open (UX-hostile), (b) the `initiate_login_uri` baked
into the seed dump pointed at `localhost:8300` and survived OAuth-redirect
rewrites (Known Issue #13 in `deploy/RAILWAY.md`). HMAC sidesteps both —
no consent dance, no seed-baked URLs.

---

## 4. Caching & Context Strategy

### 4.0 As-built notes (read first)

The §4 design shipped largely as planned, with a few production refinements
worth flagging up-front before the detailed sub-sections:

- **SSE keep-alive on `/chat`** (commit `4c4fe4cae`,
  `agent/src/http/routes/chat.ts:176-200`). The chat endpoint emits a
  `: keepalive <iso>\n\n` comment every 10 s when no real event has fired.
  Without this, Railway's edge proxy drops the connection at ~60 s of
  silence and clinicians see the spinner spin forever during a slow
  multi-tool turn.
- **Per-trace Langfuse sample rate** (commit `a75dfdd16`,
  `agent/src/observability/tracer.ts:40-53`). `LANGFUSE_SAMPLE_RATE` (0..1,
  default 1.0) flips a uniform-random coin per top-level trace. Sampled-out
  traces still execute identically — only the Langfuse upload is skipped —
  so request behavior never changes with sampling. Set to 0.10–0.25 once
  ClickHouse storage becomes the bottleneck (per-tier guidance in §7).
- **Prewarm window expanded to 3 h, with cache invalidation endpoint**
  (commit `96cc6f211`, `agent/src/http/routes/invalidate.ts`). The
  planning text said T-30 min for Layer 2 prewarm; production widened the
  candidate window so the rolling worker has time to absorb scheduling
  noise without missing a render. `/invalidate/:patientId` lets OpenEMR
  write hooks drop a stale entry mid-window.
- **Briefing path actually reads Layer 2** (commit `2250471df`). An
  embarrassing earlier bug had prewarm writing summaries that the briefing
  request ignored — every "warm" briefing was actually re-rendering. The
  fix wired `summaryCache.get` into the briefing handler.
- **Conversation-archive Postgres deferred.** The planning doc's §4.14
  long-term archive lives in Postgres; for MVP that table doesn't exist
  yet — Redis sliding-window state + Langfuse traces cover the
  audit-reconstruction need until a real customer requires the 6-year
  store.

### 4.1 Critical distinction: cache size ≠ LLM context size
These are two separate budgets and must be reasoned about independently.

| | What it is | Constraint | Cost |
|---|---|---|---|
| **Cache (Redis)** | Server-side store of pre-fetched FHIR bundles | Memory (cheap) | ~$0 |
| **LLM context** | What we inject into each Claude call | Tokens + window size | $$$ |

A complex multi-decade patient chart can be 5–50 MB of FHIR JSON ≈ 1–12 million tokens. That blows past Claude's 200K standard window (and is borderline at 1M with the long-context flag), and would cost $3–5 per query — untenable at scale. **Therefore:** we cache *generously* but inject *minimally*.

### 4.2 Cache design (server-side) — two layers, two key shapes

There are **two distinct things being cached**, and they have different lifetimes and different key shapes because they're produced by different OAuth grant types (see §3 for the grant-type rationale).

**Layer 1 — `bundle:{site}:{patientId}` (FHIR data, populated by pre-warm worker)**

- **Populated by:** the pre-warm worker, using a `client_credentials` token with `system/*.read` scopes (SMART Backend Services). No clinician interaction required.
- **Value:** focused but generous bundle (~200 KB–1 MB):
  - Active problems
  - Active medications + history
  - Allergies
  - Last 10 encounters (summary)
  - Labs from past 12 months
  - Recent encounter notes (DocumentReference) — the unstructured chart context UC-3 and UC-5 need
  - Care team / care plans
- **TTL:** 5–10 min.
- **Why per-patient (not per-user):** the FHIR data is the same regardless of who's reading it. Memory math at hospital scale (300 users × 50 patients) drops from ~15K entries to ~1.5K entries by keying per-patient. ACL safety is preserved by the read-time check below — never by key-shaping.

**Layer 2 — `summary:{site}:{userId}:{patientId}:{appt_id}` (rendered LLM briefing)**

- **Populated by:** the pre-summarize stage (§4.9 stage 2), running as a backend job.
- **Value:** the rendered briefing prose (~1–3 KB).
- **TTL:** until the appointment ends (then evict).
- **Why per-user:** the briefing's specialty prompting and ACL view are user-specific (the prose for Dr. Chen the cardiologist differs from Dr. Patel the family-medicine doc, even on the same patient). User-specific cache here is correct.

**Read-time ACL gate (the load-bearing safety check):**

```
agent receives a request from clinician U for patient P
  ├─ ACL check via OpenEMR (~10 ms): can U see P?
  │     ├─ NO  → 403, no cache touched, audit log records the denial
  │     └─ YES → proceed
  ├─ check Layer 2: summary:{site}:{U}:{P}:{appt_id}
  │     ├─ HIT  → return rendered briefing instantly
  │     └─ MISS → load Layer 1: bundle:{site}:{P}, render briefing inline
  └─ verification re-fetches use U's auth-code token (so audit row attributes to U)
```

**Population triggers (Layer 1 — bundle):**
1. Day start: pre-warm worker enumerates all active appointments + active inpatient encounters across the site, fetches bundle for each.
2. T-minus-15-min before each scheduled appointment (rolling, picks up same-day adds).
3. Polling for new active encounters every ~30 s (catches walk-ins per §4.8).
4. On-demand fallback: cache miss in agent path → live FHIR fetch with a *user* token (no system token needed for the fallback path) → populate.

**Population triggers (Layer 2 — rendered briefing):**
- T-minus-30-min before each scheduled appointment, *for each clinician on the appointment* — so Dr. Chen and Dr. Patel each get their own pre-rendered briefing for any patient they're scheduled to see.

### 4.3 LLM context design (what we actually inject)
**Pattern: thin summary card + tool-described retrieval.** Modeled directly on OpenEMR's Patient Summary screen — clinicians have already validated what belongs in an at-a-glance view.

- **Default injection (~1–3K tokens):** "summary card" serialized from the cached bundle:
  - Demographics + identifiers
  - Active problem list (names + dates, not full Condition JSON)
  - Active medications (names + doses + dates)
  - Allergies
  - Most recent vitals
  - Last 3 encounter dates + types
- **Plus tool descriptions** that tell the agent *what else exists and how to ask*:
  - `get_lab_trend(loinc_code)` — historical values for a specific lab (UC-4); LOINC resolution via the lab-name map (§2.3)
  - `get_recent_encounters(count)` — list recent visits; the model uses this to find the encounter id behind a question
  - `get_encounter_note(encounter_id)` — unstructured note text via the encounter's `DocumentReference` (used by UC-3, UC-5 — refill safety reads notes for "do not restart NSAIDs"-style instructions; provenance reads notes for indication)
  - `get_active_medications(...)` / `get_active_problems(...)` / `get_allergies(...)` — the structured pulls used for UC-2 reconciliation and UC-3/UC-5 drilldowns. Med-provenance traversal (commit `MedicationRequest.encounter` → `Encounter` → note) is composed from these tools by the model rather than via a dedicated `get_medication_history` tool — that planning name was never built.

The agent self-orchestrates: if the question can be answered from the card, no further FHIR calls. If it needs detail, it pulls precisely what it needs. This is **agentic retrieval** (the same pattern Anthropic's Skills formalizes) — fundamentally cheaper, faster, and more accurate than dumping the chart into context.

### 4.4 Why this matches the case study's verification requirement
Each tool call returns specific FHIR resources with stable `resource.id`s. Every claim the agent makes can be tagged with the id of the resource it came from, and the verification layer can re-fetch that exact resource to confirm. This isn't bolted on — it falls out of the retrieval pattern naturally.

### 4.5 Privacy + HIPAA implications
- Cached data is PHI. It inherits OpenEMR's HIPAA posture.
- Redis must not have an exposed port; intra-compose only.
- Cache reads MUST be auditable at the agent layer: every Layer 1 or Layer 2 cache hit emits a log entry with `user_id`, `patient_id`, `cache_layer`, `timestamp`. This is the user-attributable trail (since the FHIR fetch was done with a system token, the OpenEMR audit log shows the system identity for the underlying reads — the agent's own log fills the user-attribution gap).
- The Layer 1 bundle is keyed per-patient (NOT per-user). ACL safety is enforced at *read time* by an explicit OpenEMR ACL check before any cache hit is served. A user who lacks ACL on a patient cannot trigger a cache serve for that patient — ever.
- The summary card and rendered briefing are derived data but still PHI; transmission to Anthropic is covered by the assumed BAA.

### 4.6 Staleness handling
- For high-stakes verification re-fetches (e.g., "is patient currently on warfarin?"), the verification layer should bypass the cache and go to FHIR live.
- For low-stakes context (e.g., "list patient's chronic problems"), cached is fine within TTL.

### 4.7 Implementation sketch (TypeScript)
Each module has one responsibility. The cache is keyed per-patient (not per-user) because the FHIR data is the same regardless of who's reading; ACL safety is a separate read-time check.

```typescript
class BundleCache {
  // Layer 1: FHIR data, keyed bundle:{site}:{patientId}.
  // Knows about Redis. Does not know about FHIR or patients.
  async get(site: string, patientId: string): Promise<Bundle | null> { /* ... */ }
  async set(site: string, patientId: string, bundle: Bundle): Promise<void> { /* ... */ }
}

class SummaryCache {
  // Layer 2: rendered briefings, keyed summary:{site}:{userId}:{patientId}:{apptId}.
  async get(site: string, userId: string, patientId: string, apptId: string): Promise<string | null> { /* ... */ }
  async set(site: string, userId: string, patientId: string, apptId: string, prose: string): Promise<void> { /* ... */ }
}

class AclGate {
  // The load-bearing safety check. Calls OpenEMR's ACL endpoint with the user's token.
  // Returns true iff this user is permitted to view this patient.
  async canView(userToken: string, patientId: string): Promise<boolean> { /* ... */ }
}

class FhirClient {
  // Knows how to authenticate and fetch resources. Stateless.
  // Accepts either a user token or a system token; same shape.
  async fetchSummaryBundle(patientId: string, token: string): Promise<Bundle> { /* ... */ }
  async fetchResource(resourceType: string, id: string, token: string): Promise<Resource> { /* ... */ }
}

class TokenSource {
  // System token for pre-warming (client_credentials grant); cached + auto-renewed.
  async getSystemToken(): Promise<string> { /* ... */ }
  // User token comes from the inbound request; not minted here.
}

class AgentContextLoader {
  // Foreground path: serve a request from clinician U about patient P.
  constructor(
    private acl: AclGate,
    private bundleCache: BundleCache,
    private fhir: FhirClient,
    private auditLog: AuditLog,
  ) {}

  async load(site: string, userId: string, userToken: string, patientId: string): Promise<Bundle> {
    if (!await this.acl.canView(userToken, patientId)) {
      this.auditLog.recordDenial(userId, patientId);
      throw new ForbiddenError();
    }
    const cached = await this.bundleCache.get(site, patientId);
    if (cached) {
      this.auditLog.recordCacheHit(userId, patientId, "bundle");
      return cached;
    }
    const bundle = await this.fhir.fetchSummaryBundle(patientId, userToken);
    await this.bundleCache.set(site, patientId, bundle);
    return bundle;
  }
}

class PreWarmWorker {
  // Background path: no user, system token only.
  constructor(
    private tokens: TokenSource,
    private bundleCache: BundleCache,
    private fhir: FhirClient,
  ) {}

  async warmPatient(site: string, patientId: string): Promise<void> {
    const sysToken = await this.tokens.getSystemToken();
    const bundle = await this.fhir.fetchSummaryBundle(patientId, sysToken);
    await this.bundleCache.set(site, patientId, bundle);
  }
}
```

Pre-warming worker iterates today's panel + active encounters on a scheduled loop, calling `warmPatient(...)` for each. Stays in-process for MVP; BullMQ or similar if/when we need multi-worker retries and observability.

### 4.7.1 Scope: clinician-only, not patient portal
The agent is exposed only to clinical users (Physicians, Clinicians). The patient portal (`/portal/`) does not have access. Rationale: token cost, scope complexity (`patient/` vs `user/` SMART scopes have different semantics for portal users), and the case study's scenario is explicitly the clinician's workflow. If a patient-facing variant is desired later, it would be a separate agent with separate scope handling.

---

### 4.8 Panel-Based Trigger Model (unifies PCP, ED, Hospitalist)

The schedule-driven pre-warming above is *one* trigger pattern, sufficient for primary care. The case study's three example users have **different trigger patterns** (scheduled, walk-in, inpatient rounding), but they all share **one underlying abstraction**: a *current panel* of patients the clinician is responsible for right now. We unify on that.

| User | What feeds the panel | Pre-warm latency | As-built status |
|---|---|---|---|
| **Primary care (20-patient day)** | Today's appointment schedule | T-minus-30min before each appointment | ✅ implemented |
| **ED resident (overnight intake)** | Active encounters with `in-progress` status | Immediately on encounter creation (registration) | ⏳ partial — the active-encounter scan is implemented, but there's no real-time **registration event listener**: a walk-in registered between two scan ticks waits up to one tick (~30-60s) for prewarm. A push trigger from `PatientService::CREATED` / encounter-create hook is the missing piece. |
| **Hospitalist (rounding)** | Admitted inpatients on the unit + new overnight admits | Day-start + on each new admission event | ⏳ partial — same root cause: the scan picks up new `class=IMP` rows on its next tick, but there's no admission-event push trigger. |

**Same machinery downstream**: patient enters panel → FHIR pre-fetch into Redis → cache stays warm while on panel → evicts when patient leaves (discharged, visit completed, end of shift). Only the trigger source changes.

**As-built reality:** the prewarm worker (`agent/src/prewarm/`) drives off two pollers — appointment-window scan + active-encounter scan. There is **no event-based trigger**: nothing subscribes to `PatientService::CREATED`, encounter-create hooks, or admission events. PCP works because a primary-care panel is fully described by today's appointment schedule, which the appointment scan covers. ED + hospitalist would each need a new push-trigger source plumbed into `panel-scanner.ts` to hit the latency targets above; without it, both still work but with up to one poll-tick of warmup latency added.

### Trigger implementations — rolling, not surge

**Critical refinement:** the original sketch had a "LOGIN" trigger that pre-warmed *everyone on a clinician's schedule at once*. That creates a surge — at 7 AM when shifts start, every connected clinician's pre-warm jobs fire simultaneously, hammering OpenEMR's MariaDB and the Anthropic API in a thundering herd. Bad for tail latency, bad for cost spikes, bad for rate-limit headroom.

**The rolling trigger model replaces the surge with a continuous trickle.** A single worker (or small worker pool) wakes up every ~30 s and looks at a rolling window: *"What patients are due to be seen in the next 30 minutes (across all clinicians) AND aren't already cached?"* It warms a small batch from that window, then sleeps. As time advances, new patients enter the 30-minute lookahead window and old ones exit (either visited or no-show). Pre-warm load is naturally smoothed across the day.

**The rolling worker loop:**

```
every 30 seconds:
  candidates = []
  for each active clinician's panel:
    candidates += patients in panel needing service in next 30 min that aren't in Layer 1 cache
    candidates += patients in panel with appointment in next 30 min that aren't in Layer 2 cache for THIS clinician
  shuffle(candidates)                                     # avoid clustering by clinician
  for batch in chunks(candidates, BATCH_SIZE=5):         # cap concurrent FHIR/LLM in flight
    in parallel: warm each (Layer 1 first, then Layer 2 if appt exists)
  sleep until next tick
```

**Trigger sources feeding the rolling worker** (no longer surge-based):

| Source | Adds to candidate set when... | Maps to user | As-built |
|---|---|---|---|
| `SCHEDULE` | Appointment in `openemr_postcalendar_events` falls within the 30-min lookahead window | PCP | ✅ |
| `CHECK-IN` | `pc_apptstatus` transitions to `'@'` (Arrived) — refresh that patient's Layer 1 in case of staleness | PCP | ⏳ relies on the next SCHEDULE tick rather than an event push |
| `REGISTRATION` | New row in `form_encounter` with `DATE(date) = CURDATE()` and `id > last_seen_id` (encounter watermark poll) | ED resident, walk-ins | ⏳ active-encounter polling tick exists; no `PatientService::CREATED` push |
| `ADMISSION` | New `form_encounter` row with `class=IMP` (inpatient) | Hospitalist | ⏳ same — picked up by next tick, no push |
| `PANEL_REFRESH` | Per-clinician background sweep on a 5-minute cycle — re-checks the panel definition (today's appts + active encounters assigned) and adds any new entries | All — replaces the LOGIN surge | ✅ via the rolling 30-60s tick |

**Load math (300-clinician hospital, sanity check):**
- Active panels: 300 clinicians × ~8 patients in 30-min window = **~2,400 candidates** at any moment
- Most are already cached (TTL 5–10 min, refreshed before exit)
- Net new pre-warms per minute: ~30–50
- Per pre-warm: ~3 s (1.5 s FHIR fetch + 1.5 s LLM render for Layer 2)
- Total worker-seconds per minute: ~120 s — **needs ~2 worker processes** to stay under 100% utilization
- vs. surge: same total work, but compressed into a 5-minute window at shift start = peak load 12× higher; needs 24+ workers OR everyone waits

**Eviction:** Layer 1 entries TTL out at 5–10 min and are re-warmed if still in any panel. Layer 2 entries are explicitly evicted on appointment status `>` (Checked out) or `?` (No show). End-of-shift sweep clears anything still cached for inactive clinicians.

**OpenEMR features we plug into (already exist, no changes needed):**

- `interface/new/` — new patient + new encounter registration flow
- `interface/patient_tracker/` + `patient_tracker` table — OpenEMR's existing flow board (analog of Epic ED Tracker / Cerner LaunchPoint). Status transitions (waiting → in room → with provider → checked out) give us secondary refresh signals.
- `pc_apptstatus` on calendar events — check-in / no-show / checkout state.
- `form_encounter` — the universal active-patient signal (encounter-id watermark poll on a 30-second cycle).

OpenEMR has no true event bus; the rolling 30-second poll on the `form_encounter` watermark is the practical answer. Push (a hook in OpenEMR's encounter-creation path) is a future enhancement, not MVP.

### What real EHRs do (precedent)
Epic ED Tracker, Cerner FirstNet, and similar all treat *registration* as the prefetch trigger — not appointment time. As soon as the front desk creates an active encounter, the system runs an MPI lookup and loads the chart into a tracking board visible to all on-duty clinicians. The waiting-room time between triage and physician contact (10–90 min depending on acuity) is the warmup window. When a physician "claims" the patient, their personal workspace gets a primed chart.

### Honest caveat: OpenEMR is outpatient-shaped
OpenEMR's ED workflow support is thin compared to Epic/Cerner. The Synthea demo data we imported doesn't model ED flows well (no triage timestamps, no ESI levels, encounters mostly `class=AMB`). For an ED demo we'd either need to seed ED-flavored encounters synthetically or treat ED as an event-trigger demonstration with a thin synthetic walk-in rather than a deep ED workflow. Decision should be reflected in `USERS.md` once a target user is committed.

---

### 4.9 End-to-End Pipeline

```
ROLLING WORKER (every 30 s, continuous, no surges)
   │
   ▼
1. CANDIDATE SCAN (no LLM, cheap)
   - Across all active clinicians: find patients due to be seen in the next 30 min
   - Subtract anything already in Layer 1 (or Layer 2 for the appointment-bound clinician)
   - Result: small batch of net-new pre-warm candidates (typically 0-20)

2. PRE-FETCH (no LLM)
   - For each candidate: FHIR fetch summary bundle → bundle:{site}:{patientId}
   - Worker uses system token (client_credentials grant)
   - Capped at BATCH_SIZE=5 in flight; over-budget candidates wait for the next tick

3. PRE-SUMMARIZE (LLM call, out-of-band)
   - For each (patient, clinician, appointment) where Layer 2 is still empty
   - Pull cached bundle from Layer 1
   - Inject the appointment's reason-for-visit (`Appointment.reasonCode` /
     appointment-type label) AND the clinician's specialty into the system prompt
     — reason-for-visit is the PRIMARY axis (annual vs diabetes follow-up vs
     acute back pain produce very different briefings per USERS.md UC-1);
     specialty is secondary (cardiologist vs primary care frames the lens)
   - Single-shot LLM call → "visit briefing" prose
   - Verify each claim against FHIR resource ids (per §5)
   - Cache rendered summary → summary:{site}:{userId}:{patientId}:{apptId}

VISIT TIME (clinician opens chart)
   │
   ▼
4. INSTANT SURFACE
   - UI reads summary:{site}:{userId}:{patientId}:{apptId} from Redis
   - ~0 ms LLM latency at moment of need (no API call — prose pre-rendered);
     end-to-end UI time-to-first-byte is bounded by UC-1's ≤200 ms target,
     dominated by the Redis read + iframe render

5. MULTI-TURN Q&A (clinician follow-ups)
   - Tool-use loop: get_lab_trend, get_recent_encounters, get_encounter_note, get_active_medications, ...
   - Each tool call = scoped FHIR fetch (cache-through Layer 1)
   - Verification cites FHIR resource ids inline (per submit_final_answer in §4.11)

WALK-IN / UNSCHEDULED FALLBACK
   - Patient appears in form_encounter → next 30s rolling tick picks them up
   - Worst case: clinician opens chart before next tick → Layer 2 cache miss → Layer 1 cache miss
     → on-demand FHIR fetch + just-in-time summary (~7.5s, per §4.13a bench)
   - Typical case: rolling tick caught the new encounter before clinician opens chart
     → at minimum Layer 1 hit (~2.2s with on-demand summary)
```

**Design rationale:**
- **Cheap stage runs eagerly, expensive stage runs lazily-but-not-last-minute.** Pre-fetching is FHIR-only ≈ pennies. Pre-summarizing is an LLM call ≈ cents per patient — affordable but worth deferring until the visit is likely. T-30 minimizes no-show waste vs. pre-generating at 6am for everyone.
- **Zero LLM latency at moment of need.** Briefing is rendered prose sitting in Redis. Clinician's first interaction with the agent is instant, even on cloud deployment. The 90-second visit budget is preserved entirely for thinking and follow-ups.
- **Multi-turn covers what the briefing didn't.** Briefing is always-the-same shape; questions are always-different. Agentic retrieval handles the long tail.
- **Verification is built in at two stages:** at pre-summarize (against the bundle) and during follow-up Q&A (against live FHIR).

**Reason-for-visit and specialty prompting (MVP shape):**
Per USERS.md UC-1, the briefing's *shape* must vary by **reason-for-visit** (primary axis) and the clinician's **specialty** (secondary axis). Single agent, both signals injected into the system prompt at pre-summarize time:

- **Reason-for-visit (primary):** drawn from `Appointment.reasonCode` or appointment type label. Example: *"This is a diabetes follow-up — prioritize A1C trend, medication adherence, foot/eye exam status, and any med changes since last visit."* vs *"This is an acute back pain visit — prioritize MSK history, prior opioid exposure, and any imaging from the past 12 months."* Same patient, different briefing.
- **Specialty (secondary):** the clinician's role frames the lens. *"You are briefing Dr. Okonkwo, Cardiology. Where the data is ambiguous, default to a cardiac framing."* For a PCP this might be *"Default to chronic-disease management framing."*

Both signals combine into one system prompt at the pre-summarize stage. The reason-for-visit dominates because it answers *"what should this visit be about?"*; specialty answers *"how should I phrase it?"*

**Promote to multi-agent** only if eval shows a single prompt can't carry it (typically when specialties have fundamentally different verification rules — e.g., cardiology has different anticoagulation reasoning than family medicine).

### 4.10 When the LLM loop fires

There are exactly **three places** a Claude API call happens. Knowing this surface is important for cost analysis and observability.

| Trigger | Caller | Frequency | Cost shape |
|---|---|---|---|
| **Pre-summarize stage** (background) | Pre-warm worker, rolling 30–60 s tick over a 3 h appointment lookahead window | Once per (clinician, patient, appointment) | Single-shot call: ~1.5 s, **~$0.006 measured per cold briefing on Haiku 4.5** (`COSTS.md`) |
| **Initial briefing serve** (foreground) | Agent's request handler when clinician opens chart | Only on Layer 2 cache MISS (walk-in / unscheduled / TTL expired) | Same as pre-summarize but inline. Latency-visible to clinician. |
| **Multi-turn Q&A loop** (foreground) | Agent's request handler on every clinician follow-up | Once per follow-up question, possibly with multiple tool-use iterations | Variable: ~1–5 s per turn depending on how many tool calls the model makes |

If the briefing was pre-rendered (Layer 2 hit), **the clinician's first interaction with the agent triggers ZERO LLM calls** — the prose is read from Redis and returned. The first LLM call only happens when they ask a follow-up. This is the design's key cost+latency property.

### 4.11 How the LLM loop terminates

The loop is governed by an **explicit `submit_final_answer` tool**, not by `stop_reason: "end_turn"`. The model has been instructed to call `submit_final_answer` only when it's ready to produce a user-visible response; until it does, the loop continues. This shape makes verification an inline step (not a post-hoc parse) and makes "agent finished" an explicit, observable event.

**The `submit_final_answer` tool:**

```jsonc
{
  "name": "submit_final_answer",
  "description": "Call this AFTER you've gathered enough evidence to answer. Calling it ends the conversation and surfaces your answer to the clinician.",
  "input_schema": {
    "type": "object",
    "properties": {
      "answer":     { "type": "string", "description": "Plain-text answer for the clinician" },
      "citations":  {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "resource_type": { "type": "string" },
            "resource_id":   { "type": "string" },
            "claim":         { "type": "string" }
          },
          "required": ["resource_type", "resource_id", "claim"]
        }
      },
      "confidence": { "type": "string", "enum": ["high", "medium", "low"] }
    },
    "required": ["answer", "citations"]
  }
}
```

**Why tool-based instead of `end_turn`-based:**
- Citations are structured (`Citation[]`), not regex-parsed from prose. Type-safe.
- Verification runs **inside** the loop: the tool handler re-fetches each cited resource; on failure, returns `{error: "citation_X_unverifiable"}` to the model, which then has one chance to revise (drop the unsupported claim and re-submit). User-visible response only ships after all citations verify.
- Explicit log event ("agent finalized") lands in observability per request.
- Eval framework can assert "every successful eval case ends in `submit_final_answer`" — no ambiguity about what "done" means.

Cost of this design: ~150 extra tokens in the tool description, and the model occasionally forgets to call it (handled by stop condition #9 below).

**The full stop-condition table** (in priority order; the loop runner evaluates these on every Claude response):

| # | Condition | Behavior |
|---|---|---|
| 1 | `submit_final_answer` called + all citations verify | Render to clinician. **Normal termination.** |
| 2 | `submit_final_answer` called + ≥1 citation fails verification | Return `tool_result` with the failed-citation list to the model; allow ONE revision attempt; if it submits again with new failures → drop unsupported lines silently, render the rest with a count ("2 items hidden — verification failed") |
| 3 | `stop_reason: "max_tokens"` | Return the partial response with "response truncated" indicator |
| 4 | Hard iteration cap (`MAX_TOOL_ROUNDS=6`) exceeded | "I wasn't able to complete this analysis" + citations gathered so far. **Tighter than the typical 10 because clinical co-pilot questions should resolve in 2–4 rounds; 6+ usually means the model is stuck or the answer isn't in the chart.** |
| 5 | Tool error budget (`MAX_TOOL_ERRORS=3`) exceeded | "Tool failures occurred" + partial answer. Prevents thrashing on a downed FHIR endpoint. |
| 6 | **Exact repetition (1st time)** — same tool called with same canonical args (sha256 of `tool_name + canonicalJSON(args)`) within the conversation | Soft: inject a `tool_result` saying *"You just called this tool with the same arguments; the result was the same. Choose a different tool, refine arguments, or call `submit_final_answer` if you have enough information."* Continue. |
| 7 | **Exact repetition (2nd time, same hash)** | Hard stop: "agent appears stuck on the same query" + partial citations. |
| 8 | **Cyclic repetition** — last 4 tool calls form a 2-cycle (A, B, A, B) with the same args each time | Hard stop: "agent appears stuck in a tool cycle" + partial citations. |
| 9 | `stop_reason: "end_turn"` WITHOUT `submit_final_answer` having been called | Treat as a system-prompt failure. The model said "done" without using the explicit termination tool. Return "agent didn't finalize" and log this case for prompt revision. |

The loop can also be **interrupted** by the clinician (closing the chart, switching patients, explicit cancel) — the agent service receives the disconnect, stops processing, releases the conversation state. Nothing was committed to the chart, so nothing to roll back.

**Repetition-guard implementation sketch:**

```typescript
class LoopGuard {
  private callHashes: Map<string, number> = new Map();   // hash → seen count
  private recentCalls: string[] = [];                     // last 4 hashes for cycle detect
  private toolErrors = 0;
  private rounds = 0;

  // returns null to continue, or a Stop reason to halt
  observe(toolName: string, args: unknown, errored: boolean): Stop | null {
    this.rounds++;
    if (this.rounds > MAX_TOOL_ROUNDS) return { kind: "iteration_cap" };

    if (errored) {
      this.toolErrors++;
      if (this.toolErrors > MAX_TOOL_ERRORS) return { kind: "tool_error_budget" };
    }

    const hash = sha256(toolName + canonicalJSON(args));
    const seen = (this.callHashes.get(hash) ?? 0) + 1;
    this.callHashes.set(hash, seen);

    if (seen === 2) return { kind: "repetition_soft", hash };   // first repeat: warn
    if (seen >= 3) return { kind: "repetition_hard", hash };    // second repeat: stop

    this.recentCalls.push(hash);
    if (this.recentCalls.length > 4) this.recentCalls.shift();
    if (this.recentCalls.length === 4 &&
        this.recentCalls[0] === this.recentCalls[2] &&
        this.recentCalls[1] === this.recentCalls[3] &&
        this.recentCalls[0] !== this.recentCalls[1]) {
      return { kind: "cycle" };
    }

    return null;
  }
}
```

The `Stop` outcomes flow into the loop runner, which either injects a soft `tool_result` (case #6) or terminates the loop (cases #4, #5, #7, #8).

### 4.12 Concrete walkthrough — a 9:00 AM visit, end to end

```
1. Dr. Chen's 9:00 AM appointment with Mrs. R. is on the schedule.

2. 8:30 AM — Pre-summarize trigger fires for that appointment.
   • Pre-warm worker reads bundle:{default}:{mrs-r-uuid} from Layer 1
     (which itself was populated earlier in the morning's day-start sweep)
   • Worker mints a fresh client_credentials system token
   • Single LLM call: render the briefing, with Dr. Chen's
     specialty in the system prompt; verify each cited resource id
   • Write summary:{default}:{drm-uuid}:{mrs-r-uuid}:{appt-9am} to Layer 2
   • Cost: ~$0.005, ~1.5 s. Mrs. R. is not in the building yet; Dr. Chen is in another room.

3. 8:55 AM — Mrs. R. checks in. patient_tracker status flips to '@' (Arrived).
   Dr. Chen's workstation auto-loads Mrs. R.'s chart with the agent panel docked.

4. 8:55:01 AM — Agent panel makes a request to its backend with Dr. Chen's
   SMART user token + patient context (mrs-r-uuid).

5. Agent backend:
   • AclGate.canView(drm_token, mrs-r-uuid)  → true (~10 ms)
   • SummaryCache.get(default, drm-uuid, mrs-r-uuid, appt-9am)  → HIT (~1 ms)
   • Return rendered briefing
   • Audit log: "drm-uuid viewed cached briefing for mrs-r-uuid at 08:55:01"
   • Number of LLM calls in this step: ZERO.

6. Dr. Chen reads the briefing. Total LLM-attributable latency at the moment of need: 0 ms.

7. 8:55:30 AM — Dr. Chen asks "what was the indication for the gabapentin?"
   Agent enters tool-use loop:
   • Send conversation + tool descriptions to Claude
   • Claude returns tool_use: get_active_medications(patient)
   • Agent calls FHIR with the system token (HMAC mode), returns the prescribing chain
   • Claude returns tool_use: get_encounter_note(encounter_id="enc-2024-03-12")
   • Agent calls FHIR, returns the unstructured note text via DocumentReference
   • Claude returns text + stop_reason=end_turn:
     "Started 2024-03-12 by Dr. Chen for diabetic peripheral neuropathy
      [ref: MedicationRequest/abc, Encounter/enc-2024-03-12]"
   • Verification: re-fetch both cited resources → both succeed → no drops
   • Loop terminates by condition #1 (normal end_turn). Total: ~3 s, 2 LLM calls.

8. 9:00 AM — Mrs. R. enters the room. Dr. Chen has been oriented for 5 minutes.
```

This is the canonical pre-warmed path. Walk-in / unscheduled paths hit step 5 with a Layer 2 miss → Layer 1 hit → one inline LLM call (~1.5 s) → render. First-query-cold-cache (extremely rare; only if the patient was added to the panel within the last 30 seconds) hits step 5 with a Layer 1 miss → on-demand FHIR fetch with the user's token → inline LLM call → render. Even worst case is ≤5 s.

---

### 4.13 Failure modes

Each row is a real condition we expect to hit; behavior is what the agent does, plus how the user sees it.

| Failure | Agent behavior | User-visible | Audit log entry |
|---|---|---|---|
| **FHIR returns 5xx / 4xx / timeout** on a tool call | Surface the failure as a tool-result message inside the conversation; do NOT retry silently. The model sees the error, can choose to call a different tool, or include the failure in its `submit_final_answer`. If the user re-asks the same question in the same conversation, retry the same call (the failure may have been transient). If it fails again, the same error message is shown — agent does not silently mask. | "Lab data couldn't be retrieved (FHIR returned 503). What's there is shown above; the rest may be incomplete." | `tool_call_failed { tool, args, status, conversation_id, retry_count }` |
| **LLM API rate-limited / 429** | Same shape: surface in conversation. Agent's HTTP client retries once with exponential backoff (250ms then 1s); if both fail, return the failure message into the conversation. User can resend the question to retry; if rate limit persists, same error repeats. | "I'm being rate-limited by the language model. Please retry in a moment." | `llm_rate_limited { model, conversation_id, attempt }` |
| **LLM API 5xx / timeout** | One automatic retry (1s backoff). If second attempt fails, surface in conversation. | "The language model is currently unavailable. Please retry." | `llm_request_failed { model, status, conversation_id }` |
| **Patient has 0 encounters / sparse chart** | Tool returns empty FHIR Bundle (which is a valid response, not an error). The model sees emptiness and is instructed to say so explicitly: *"This patient has no recorded encounters/labs/medications in the chart."* — never fabricates. | "No encounters recorded for this patient yet." | `data_sparse { patient_id, resource_type, conversation_id }` |
| **Redis is down / cache unreachable** | Layer 1 and Layer 2 cache reads return null (treated as cache miss). Agent falls back to live FHIR fetch using the user's token. Briefing latency degrades from <100 ms to ~7.5 s (per §4.13a bench), but the agent still works. Pre-warm worker logs the failure and continues to attempt; failed pre-warms are not retried in-loop. | (Slow but functional. No error shown unless FHIR also fails.) | `cache_unavailable { layer, conversation_id }` per request that hit a degraded read |
| **HMAC JWT expires mid-conversation** (HMAC mode, the as-built default) | The 15-min HMAC bridge token is short-lived; tab.php silently re-mints it on the next panel load (still inside the active OpenEMR session). The agent rejects expired bearers with 401; the panel re-fetches `/api/agent-token` from tab.php and retries. Conversation state is keyed on `(site, userId, patientId, appointmentId)` and persists in Redis across the re-mint, so the user sees no transcript loss. If the OpenEMR session itself has expired, tab.php returns 401 and the user is bounced to the OpenEMR login — re-launching the chart yields the same conversation key and resumes. *Legacy SMART path, retained when `AGENT_HMAC_SECRET` is unset:* attempt silent refresh-token grant against `/oauth2/default/token`; on full failure show the session-expired banner. See §3.3 for the HMAC vs SMART resolver dispatch and §4.14 for the conversation-state design. | (Silent on re-mint success.) On full session expiry: OpenEMR's standard re-login banner; conversation resumes after re-login. | `token_refreshed { user_id, conversation_id }` on success, `auth_expired { user_id, conversation_id, mode: "hmac"|"smart" }` on full failure |
| **Citation re-fetch fails inside `submit_final_answer`** | Per §4.11 stop conditions #1–#2: tool returns `{error: "citation_X_unverifiable"}`; model gets ONE chance to revise; if it submits again with new failures → drop unsupported lines silently with a count ("2 items hidden — verification failed"). | The dropped-count is shown; the rest of the answer is rendered. | `citation_verify_failed { resource_type, resource_id, conversation_id }` per drop |
| **Conflicting records in the chart** (e.g., two active prescriptions for the same drug, contradictory active diagnoses) | Conflicts are **not** treated as failures. The model surfaces the conflict in the briefing or answer text itself: *"Two active metformin prescriptions exist (500 mg started 2024-01, 1000 mg started 2024-08); the more recent supersedes the older but both are marked active. [ref: MedicationRequest/abc, MedicationRequest/def]"*. The user decides what's true; the agent points out the inconsistency. This is the data-quality finding from `AUDIT.md` §4 made explicit in user-visible behavior. | The conflict is part of the prose, with citations to both sides. | `data_conflict_surfaced { conflict_type, resource_ids[], conversation_id }` (informational, not error) |

**Common pattern across the four "noted in conversation" rows** (FHIR fails, LLM rate-limited, 0 encounters, cache down): the failure is narrated to the user inside the conversation flow, not popped as a banner or modal. If the user re-asks the same question, the same call is retried; if it still fails, the same error message is shown. **No silent recovery, no silent retry-loops.** This is the user's explicit decision and is what makes the agent's behavior predictable to a clinician.

**Common pattern for conflicts:** never an error — always surfaced in the prose with citations to both sides of the conflict. Maps to UC-2 (med ↔ problem reconciliation) and UC-3 (medication provenance) success criteria in `USERS.md`.

### 4.13a Cache benchmark — measured (the data behind §4.2's "structural" claim)

To validate that Redis pre-warming is structurally necessary (not optional polish), we ran a side-by-side bench of cold vs warm pipeline on the deployed Railway instance, same patient as `AUDIT.md` §2.4.

| Path | Mean | Range (5 samples) | Note |
|---|---|---|---|
| **Cold pipeline (cache disabled simulation)** — sequential 6-resource FHIR fetch + JSON parse-and-serialize | **5.7 s** | 5.1 – 6.6 s | Parse+serialize is 65 ms; FHIR fetch dominates. |
| **Warm pipeline (Layer 1 hit simulation)** — read pre-built bundle from local file (Redis-equivalent latency) | **3 ms** | 2.7 – 3.3 ms | ~1900× faster than cold. |

Adding the LLM render step on top — **measured on the live deploy** (Langfuse export, briefing traces classified by L1/L2 cacheHit metadata; see `COSTS.md`):
- **Cold** (Layer 1 miss + Layer 2 miss, n=1): ~7.25 s — within the planning estimate (~5.7 s FHIR + ~1.5 s LLM + verification overhead).
- **Warm** (Layer 2 hit, n=79): **avg 61 ms, median 6 ms, p95 356 ms** — pure Redis read, zero LLM call, briefing prose already rendered by the prewarm worker.
- **Half-warm** (Layer 1 hit, Layer 2 miss — the bundle is cached but the rendered briefing is not, n=9): **avg ~6.0 s, median ~6.3 s, p95 ~9.9 s.** The Layer 1 hit saves the FHIR roundtrip but the inline LLM render dominates total time; this path is far slower than the planning estimate of ~2.2 s because batched verifier judge calls and verification re-fetch latency add ~3–4 s on top of the bare LLM render.

**What this tells us about Redis:**
- For the briefing pattern (UC-1, the always-on entry point): **Redis is necessary**. 7.9 s before reading is 9% of the case-study 90 s budget consumed before the clinician engages. Without cache, the briefing pattern is dead.
- For multi-turn Q&A (UC-2, UC-3, UC-4, UC-5): cold per-turn cost is ~8 s; warm (Layer 1 hit) is ~3 s. **Cache is necessary for usable interactivity**, not just briefing.

The bench validates the §4.2 design choice. Redis isn't a polish item — its absence collapses both UC patterns.

---

### 4.14 Conversation state — within a visit, across interruptions, across days

A "conversation" is the sequence of turns one clinician has with the agent about one patient during one appointment — bounded by `(site, userId, patientId, appointmentId)`. Claude is stateless; the agent reconstructs the full message history on every call. We need to store, evict, and (selectively) archive that history.

**State fields per conversation:**

```typescript
interface ConversationState {
  messages: Message[];            // running array sent to Claude on each turn
  clinicianId: string;            // user the conversation belongs to (audit attribution)
  patientId: string;              // patient context (SMART launch)
  appointmentId: string;          // visit binding (used for eviction)
  site: string;                   // multi-site namespace
  oauthUserToken: string;         // current access token (rotated silently on refresh — §4.13)
  toolCallHistory: string[];      // hashes for the §4.11 repetition guard
  createdAt: number;              // for hard-cap TTL
  lastActivityAt: number;         // for sliding-window TTL
  auditCorrelationId: string;     // stitches this conversation across all logs
}
```

#### Within a single visit (in-process)

State lives in **Redis**, keyed `conv:{site}:{userId}:{patientId}:{appointmentId}`. Each turn the agent worker reads the state, appends the new user message + Claude response + tool results, writes the updated state back. The agent service itself is **stateless** — any worker can pick up any conversation by reading from Redis. This is what makes the agent service horizontally scalable.

#### Across short interruptions (same visit)

Common scenarios that must NOT lose conversation:
- Clinician closes the tab, reopens 5 minutes later
- Browser refresh
- Internet hiccup mid-question
- Agent service restarted by Railway during a deploy

The conversation key is **deterministic from the SMART launch context** — re-launching from the same chart for the same appointment produces the same key. The new request finds the existing state in Redis and continues. No client-side state required.

**TTL strategy:**
- **Sliding window:** TTL refreshed to **4 hours** on each turn. Captures "stepped away, came back."
- **Hard cap:** **24 hours** absolute max from `createdAt`. A clinician returning a day later starts a fresh conversation (different `appointmentId` anyway, so a new conversation key would be generated regardless).
- **Explicit eviction:** when appointment status flips to `'>'` (Checked out) or `'?'` (No show), the conversation is evicted *after* archive (see below).

#### Across re-auth (same conversation, refreshed token)

Per §4.13 OAuth row: silent refresh swaps `oauthUserToken` in the existing state without disturbing `messages`. From the model's point of view, nothing happened. From the user's: their next question continues the same chat.

If refresh fails and the user re-launches via the SMART consent flow: the SMART handshake yields the same `userId + patientId + appointmentId`, the same conversation key, the same Redis entry. User sees a brief "session expired, re-launching" prompt and then the prior message history is restored.

#### Across visits (different days, same patient)

**No carryover by default.** Each appointment gets its own conversation key (because `appointmentId` differs). Reasons:
- Clinical context evolves day-to-day; yesterday's reasoning may be stale.
- HIPAA minimum-necessary: don't carry conversation history beyond the visit it pertains to.
- Cost: longer history = more input tokens per turn = more $.

If a clinician genuinely wants prior context, they re-ask. The chart is the source of truth; the agent's job is to look it up again.

#### Long-term archive (post-visit)

When an appointment is checked out (or a hospitalist's day-end sweep runs), the conversation is **archived** before Redis evicts it:

- Written to an `agent_conversations` table in a dedicated Postgres on Railway (separate from Langfuse's Postgres; schema-isolated from OpenEMR's MariaDB so the agent's archive doesn't entangle with OpenEMR's tables).
- **Encrypted at rest** because turns contain PHI.
- **Retention:** 6 years to align with HIPAA + OpenEMR's audit log retention (`AUDIT.md` §5.7).
- **Schema:** `id, site, clinician_id, patient_id, appointment_id, started_at, ended_at, turns_json (encrypted), token_count, citation_count, audit_correlation_id`.

This archive is what an auditor queries in a breach-response scenario: *"what did the agent say to user X about patient Y on date Z?"* Combined with OpenEMR's own audit log (FHIR access trail) and the agent's structured event log (LLM calls, cache hits, ACL denials), the breach-response query is fully reconstructable across three log streams.

#### What lives where (summary)

| State | Lifetime | Store | Encrypted? |
|---|---|---|---|
| In-flight messages, tool history, current token | Active visit (sliding 4 h, hard 24 h) | Redis | At rest via Redis TLS + Railway VPC isolation |
| Pre-warmed FHIR bundle (Layer 1) | 5–10 min TTL | Redis | Same |
| Pre-rendered briefing prose (Layer 2) | Until appointment checkout | Redis | Same |
| Archived conversation transcript | 6 years (HIPAA) | Agent's Postgres / MariaDB schema | App-level encryption (AES-256) |
| FHIR access audit | 6 years | OpenEMR's `log` + `api_log` tables | Per `enable_auditlog_encryption=1` (`AUDIT.md` §5.3) |
| Agent's traces / spans / generations | 30 days (configurable via Langfuse `RETENTION_DAYS`) | Self-hosted Langfuse on Railway, backed by Railway Postgres (`langfuse.railway.internal`) | Internal-network only; same trust boundary as MariaDB and Redis |

---

### 4.15 Observability — Langfuse, self-hosted on Railway

The case study requires log-answerability for four questions:
1. *What did the agent do on a specific request, and in what order?*
2. *How long did each step take?*
3. *Did any tools fail, and if so, why?*
4. *How many tokens were consumed, and at what cost?*

**Tooling: Langfuse self-hosted as a 5th service on Railway + Anthropic Console as a billing-reconciliation backstop.** Langfuse is purpose-built for LLM-app observability (traces, spans, generations, cost rollups, error filtering, eval integration) and is open-source. Self-hosting keeps PHI inside the trust boundary — same posture as Redis and MariaDB.

#### Why self-host (not Cloud)

Langfuse stores prompts, completions, and tool inputs/outputs by default. Our prompts contain the patient context bundle = **PHI**. Sending PHI to a third-party cloud (even one that signs BAAs at their Enterprise tier) widens the attack surface and the auditable-vendor list. **Self-hosting puts the trace data in the same VPC as Redis and MariaDB**, governed by the same access controls. PHI never leaves the boundary we already control.

Tradeoff: one additional Railway service (Langfuse container + a small Postgres for trace storage) and the operational burden of upgrading it. For a clinical-domain MVP the trust-boundary win is worth the extra service.

#### Mapping to the four questions

| # | Question | Langfuse primitive | Implementation |
|---|---|---|---|
| 1 | What did the agent do, in order? | **Trace** with nested spans | One trace per top-level request (chart-open or follow-up question). Spans for: ACL gate, cache lookups, FHIR tool calls, LLM calls, verification re-fetches, `submit_final_answer`. |
| 2 | How long did each step take? | Span `start`/`end` timings | Auto-recorded. Dashboard shows p50/p95/p99 by span name. |
| 3 | Did any tools fail, and why? | Span status + error metadata | Failed spans tagged `status: error`; payload includes the exception, input args, FHIR status code. Filterable dashboard. |
| 4 | Tokens and cost? | **Generation** (specialized span for LLM calls) | Anthropic SDK's `usage` object (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`) is auto-extracted by the Langfuse-Anthropic wrapper. Costed against Sonnet/Opus/Haiku pricing tables. Per-trace, per-user, per-day rollups in the dashboard. **This feeds the AI Cost Analysis deliverable directly.** |

Anthropic Console (`console.anthropic.com`) remains in the picture as the **bill-reconciliation source**: Langfuse's cost is computed (`tokens × pricing`); Anthropic Console is the source of truth for what was actually billed. If they diverge, Console wins. Same shape as a finance team reconciling estimated vs actual spend.

#### Setup

```typescript
// agent service init — runs once at startup
import { Langfuse } from "langfuse";
import Anthropic from "@anthropic-ai/sdk";
import { observeAnthropic } from "langfuse-anthropic";

const langfuse = new Langfuse({
  secretKey: process.env.LANGFUSE_SECRET_KEY,    // Railway secret
  publicKey: process.env.LANGFUSE_PUBLIC_KEY,    // Railway secret
  baseUrl:   "http://langfuse.railway.internal", // self-hosted, internal network only
});

// Wrap the Anthropic client once. Every messages.create() is now auto-traced
// as a Generation, with input_tokens / output_tokens / cache_read_tokens
// captured and costed automatically.
const anthropic = observeAnthropic(new Anthropic(), { langfuse });
```

#### Per-request tracing pattern

```typescript
// At request entry (chart-open or follow-up)
const trace = langfuse.trace({
  name: ctx.useCase,                              // "briefing" | "followup"
  userId: ctx.clinicianId,                        // user-level rollups in dashboard
  sessionId: ctx.conversationId,                  // groups follow-ups under one conversation
  metadata: { patientId: ctx.patientId, site: ctx.site, appointmentId: ctx.appointmentId },
});

// ACL gate
const aclSpan = trace.span({ name: "acl_gate", input: { patientId: ctx.patientId } });
const allowed = await aclGate.canView(userToken, ctx.patientId);
aclSpan.end({ output: { allowed } });
if (!allowed) { trace.update({ output: { denied: true } }); return 403; }

// Layer 2 cache
const l2 = trace.span({ name: "summary_cache_lookup" });
const cached = await summaryCache.get(ctx.site, ctx.clinicianId, ctx.patientId, ctx.appointmentId);
l2.end({ output: { hit: !!cached } });

if (cached) {
  trace.update({ output: cached, metadata: { cache_layer: "L2" } });
  return cached;
}

// Layer 1 cache
const l1 = trace.span({ name: "bundle_cache_lookup" });
const bundle = await bundleCache.get(ctx.site, ctx.patientId);
l1.end({ output: { hit: !!bundle } });

// LLM call — auto-instrumented via the wrap above
const response = await anthropic.messages.create({ ... });
// → Langfuse logs a Generation span with full token counts + cost

// Verification re-fetches
for (const cite of citations) {
  const v = trace.span({ name: "verify_citation", input: cite });
  await fhir.fetchResource(cite.resource_type, cite.resource_id, userToken);
  v.end();
}

trace.update({ output: response });
```

Each request becomes a single trace tree with the full timing/error/cost picture. The dashboard at `cloud.langfuse.com` lets you click any trace to see the entire nested span tree, expand any LLM call to see input/output, and group by user/session/use-case for rollups.

#### What you get for the case-study deliverables

- **AI Cost Analysis** — Langfuse dashboard exports per-user / per-use-case / per-day cost. Multiply by user-count multiples for the 100/1K/10K/100K projections. Real numbers from the deployed instance, not paper math.
- **AI Interview defense** — "here's a trace dashboard" is much more persuasive than "let me grep some JSON." Easy share-link to a representative trace makes the agent's behavior legible to non-engineer evaluators.
- **Eval-suite integration (later)** — Langfuse natively supports attaching eval scores to traces. When we build the eval suite for Thursday, results land in the same dashboard.

#### What's outside Langfuse's scope

- **HIPAA legal audit trail** — stays in OpenEMR's `log` / `api_log` (`AUDIT.md` §5.2). Langfuse is *engineering* observability, not the regulatory audit log.
- **Archived conversation transcripts** — stay in their own Postgres (§4.14), encrypted, 6-year retention. Langfuse's Postgres trace store is configured for 30-day retention by default; not designed for multi-year forensic retention.
- **Bill of record** — Anthropic Console. Langfuse computes cost from token counts × pricing tables; Console is what was actually billed. They should match; if they diverge, Console wins.

#### Deployment on Railway (as-built — 5 Langfuse services, not 2)

Langfuse v3 split the planning-stage two-service shape into a five-service
stack (commit `bdaa5b160`). What ships in production:

1. **`langfuse`** (web) — `langfuse/langfuse:latest`, public UI.
2. **`langfuse-worker`** — `langfuse/langfuse-worker:3`, async ingestion +
   scoring; internal-only.
3. **`langfuse-clickhouse`** — `clickhouse-server:24.3-alpine`, columnar
   trace + observation storage; 5 GB volume on `/var/lib/clickhouse`.
4. **`langfuse-redis`** — Dockerfile-built `redis:7-alpine` with
   `--requirepass` baked into `CMD` (Railway's start-command override
   doesn't reach upstream-image entrypoints — Known Issue #16 in
   `deploy/RAILWAY.md`); 1 GB volume on `/data`.
5. **`langfuse-minio`** — Dockerfile-built `minio/minio:latest` with
   bucket-init baked into `CMD` (Known Issue #17); 5 GB volume on `/data`.

Plus the existing **`Postgres` plugin** (shared with any future agent-side
metadata; langfuse v3 added its own tables alongside whatever was there).

**Headless bootstrap** (commit `bdaa5b160`, deprecates the old "create
keys via UI" step). Setting `LANGFUSE_INIT_USER_EMAIL`,
`LANGFUSE_INIT_USER_PASSWORD`, `LANGFUSE_INIT_USER_NAME`,
`LANGFUSE_INIT_ORG_ID`, `LANGFUSE_INIT_ORG_NAME`,
`LANGFUSE_INIT_PROJECT_ID`, `LANGFUSE_INIT_PROJECT_NAME`,
`LANGFUSE_INIT_PROJECT_PUBLIC_KEY`, and
`LANGFUSE_INIT_PROJECT_SECRET_KEY` on the `langfuse` web service before
first boot creates the org / project / API key in one shot — no UI signup,
no manual key-copy step. The PK/SK can be any opaque string
(`pk-lf-<hex>` / `sk-lf-<hex>`); they're immediately valid against
`/api/public/...` and get wired into the agent on the same deploy.

Agent reaches Langfuse over the internal network at
`http://langfuse.railway.internal:3000`. Trust boundary unchanged.

#### Operational details (as-built)

- **Sampling:** ships configurable via `LANGFUSE_SAMPLE_RATE` (default 1.0;
  per-trace coin flip — sampled-out traces still execute, only upload skipped).
- **Cost shown in trace `totalCost`:** ~$0.018 per chat trace for a typical
  list query (see `COSTS.md` for the per-component breakdown).
- **Judge LLM as nested generation** (commit `44a208fbb`). The verifier
  judge calls were initially missing from Langfuse — they ran inside the
  verifier without the SDK wrapping, so cost telemetry undercounted by ~half
  on list answers. Fix: pass the wrapped Anthropic client into
  `HaikuJudgeLlm` (see `agent/src/main.ts:172`) so judge calls record as
  generations under the parent chat trace.
- **PHI scrubber:** every attribute write passes through
  `agent/src/observability/scrubber.ts` (allowlisted keys; raw payloads
  serialized through `scrubPayload`). PHI never lands in trace attrs.
- **Retention:** `RETENTION_DAYS=30` env var on `langfuse` web; tunable.
- **Failure mode:** SDK buffers in-memory and retries; if Langfuse is down,
  the agent keeps serving requests, observability degrades silently.

**Pre-deployment items moved to §6.2.**

---

### 4.16 UI integration — chart-embedded panel via SMART launch

The agent surfaces as an **embedded panel docked to the right of the patient chart**, auto-launched with the chart-open SMART context. This is the committed UI integration choice (resolves outstanding-item §5).

#### Why chart-embedded (not top-level tab)

| Option | Shape | Why we picked / didn't |
|---|---|---|
| **Chart-embedded panel via SMART launch** ✅ | Panel docks to the right of the patient chart; auto-launches with `patient` context from SMART | Patient context is automatic — no extra click, no patient picker; matches the case-study "90 seconds between rooms" scenario directly; Layer 2 pre-rendered briefing surfaces the moment the chart opens |
| Top-level tab in OpenEMR's tab system | Clinical Co-Pilot tab peer to Messages; user clicks button to start chat | Cleaner visual but loses the "agent is right there with the chart" UX; user has to navigate + select patient again |
| Standalone SMART app launched from app menu | Separate window, full SMART-on-FHIR launch sequence | Most "compliant" with SMART spec but heaviest UX (window switching) |

The panel is delivered as a **custom module** under `interface/modules/custom_modules/oe-module-clinical-copilot/` (using OpenEMR's existing module extension model — `AUDIT.md` §5.6). The module hooks into the patient summary screen render path and injects an iframe in the right-rail; the iframe's `src` includes the SMART launch context (`iss`, `launch`) so the agent can complete the SMART authorization-code handshake on first load and bind to the patient automatically. ACL-gated install via `admin/manage_modules`. Total module footprint: ~50 LOC PHP + ~200 LOC TSX in the agent service.

#### Patient context flow — HMAC bridge + in-panel picker (as built)

The shipped flow is **not** the planning-stage SMART authorization-code dance —
the SMART consent dialog fired on every chart open (UX-hostile) and the seed-baked
`initiate_login_uri=localhost:8300` survived OAuth-redirect rewrites
(`deploy/RAILWAY.md` Known Issue #13). Instead:

1. **Initial bind** — the panel mounts, `loadInitialPatient` (`panel.js:238`) calls
   the agent's `?action=next-scheduled` endpoint with the HMAC JWT from `tab.php`,
   pins to that patient, and kicks off the briefing render.
2. **In-panel picker** (`#patient-picker-toggle`) — Dr. Chen can switch off the
   auto-pinned patient at any time; the picker re-binds the conversation to the
   new `(userId × patientId)` cache key and resets the in-flight chat history.
3. **Token re-mint** — the HMAC JWT carries a 15-min `exp`; tab.php re-mints
   it on the next panel load inside the active OpenEMR session. See §4.13's
   "HMAC JWT expires mid-conversation" failure-mode row for the full path.

The legacy SMART authorization-code grant remains wired (selected when
`AGENT_HMAC_SECRET` is unset) and is the right choice for a multi-tenant /
external-client deployment that can register a fresh confidential client per
tenant. For the embedded-panel-inside-OpenEMR case study scenario, HMAC wins
on UX and operational simplicity.

#### Conversation persistence — within-visit kept, across-day discarded

The chat history persists **within a visit** — close the panel mid-visit and reopen, the prior turns are still there (per §4.14 sliding-window state in Redis). Across days, **a different appointment produces a different conversation** (the key is `conv:{site}:{userId}:{patientId}:{appointmentId}` and `appointmentId` differs per visit), so yesterday's chat doesn't appear in today's session — even with the same patient and same clinician.

The HIPAA archive (§4.14 long-term archive subsection) still records every turn for the 6-year audit retention requirement. User-facing "no across-day history" is a UX choice; the regulatory record-keeping is non-negotiable.

#### Pre-rendered briefing (UC-1) — works as designed

The pre-summarize stage at T-30 min (§4.9 stage 2) lands the rendered briefing in Layer 2 cache for the (clinician, patient, appointment). When the clinician opens the chart, the embedded panel auto-loads with patient context, reads from Layer 2, displays the briefing instantly. UC-1's ≤ 200 ms time-to-first-token success criterion is preserved.

#### What gets built

In the OpenEMR fork:
- New folder `interface/modules/custom_modules/oe-module-clinical-copilot/`
- Module manifest registering a render hook on the patient summary screen
- A small PHP page that injects the iframe into the right-rail with SMART launch params

In the agent service repo:
- React/TSX UI for the embedded panel
- SMART OAuth handshake on first load (authorization-code grant)
- Streaming chat UI with citation-link rendering (`[ref: Resource/id]` becomes a click-target that opens the resource in OpenEMR's existing detail view)

---

## 5. Verification Layer

### 5.1 Requirement

Every clinical claim must be traceable to a specific source in the patient's record (case study, page 3). Domain constraints (clinical rules, dosage thresholds, interaction flags) must be enforceable. The verification layer is what makes the agent's output trustworthy enough to put in front of a licensed clinician.

### 5.1a As-built dispatcher (read first)

The verifier ships as a three-stage dispatcher in
`agent/src/verify/verifier.ts`:

1. **Recommendation detector** runs first
   (`agent/src/verify/recommendation-detector.ts`). If any cited claim reads
   as prescriptive ("should," "recommend," "consider starting," "advise"),
   **every** claim in the answer auto-fails with reason
   `prescriptive_language` and the orchestrator gets one revision opportunity
   to re-phrase observationally. This is the system-prompt invariant from
   §5.4a backstopped at the verifier layer.
2. **Class detection** (`agent/src/verify/class-detector.ts`) routes each
   surviving citation: literal field equality → A; paraphrased display +
   multi-resource derivations + bare/no-field citations → B; max-dose claims
   → C. Commit `60a489cb1` was the load-bearing fix here — Class A was
   silently rejecting paraphrased displays ("Type 2 diabetes" vs the SNOMED
   display "Diabetes mellitus type 2") as `field_mismatch`, so list answers
   dropped item-by-item. The detector now routes display-shaped fields and
   bare citations to Class B by default.
3. **Class B is batched** (commit `44a208fbb`,
   `agent/src/verify/class-b.ts`). All Class B citations in one chat reply
   collapse into a single judge LLM call (`judgeBatch`), wrapped by a
   `verify.class-b.batch` Langfuse span carrying `batchSize`, `passCount`,
   `failCount`, `durationMs`. Per-turn judge fan-out dropped from ~3–5
   sequential calls to ~1.34 batched calls (`COSTS.md`); the verifier-side
   spend on list answers fell from ~$0.007 to ~$0.0007 per query.

Spans emitted per chat trace: `verify.class-a` (one per Class A citation),
`verify.class-b.batch` (one per chat with the whole batch), `verify.class-c`
(one per dose-rule check). The dispatcher tag lets the dashboard show which
class is the slow one.

### 5.2 Mechanism — inline via `submit_final_answer`

Verification is **not** a post-hoc parse step. It runs **inline as part of the LLM tool-use loop**, enforced by the structure of the `submit_final_answer` tool defined in §4.11. Three properties of that tool give us verification by construction:

1. **Citations are structured input, not parsed prose.** The tool's `citations` parameter is `Citation[]` with `{resource_type, resource_id, claim}` per entry. The model must produce structured citations to call the tool at all — there is no path where the model emits unstructured prose and we have to regex-parse `[ref: ...]` markers out of it.

2. **The tool handler verifies before returning success.** When the model calls `submit_final_answer`, the handler:
   - Iterates each `Citation`
   - For each, calls `FhirClient.fetchResource(citation.resource_type, citation.resource_id, userToken)` — **live, bypassing both cache layers** because verification is high-stakes
   - Confirms the resource exists AND that its content supports the `claim` field semantically (string match for direct-quote citations; LLM-as-judge for paraphrased claims — see §5.3)
   - If all citations verify → tool returns success → loop terminates → response renders to clinician
   - If any citation fails → tool returns `{error: "citation_X_unverifiable", failures: [...]}` → loop continues; model sees the failure list and gets one chance to revise (drop the unsupported claims, re-call `submit_final_answer` with the trimmed citation set)

3. **Failure paths are bounded by §4.11 stop conditions.** First retry is allowed (stop condition #2). Second submission with new failures triggers silent drop with a count ("2 items hidden — verification failed") and renders the rest. All-citations-fail returns "I couldn't ground my answer in the chart" with no prose. So the verification layer cannot loop indefinitely on bad citations — the §4.11 cap is the backstop.

### 5.3 Verification rule set — three classes of claims

Not every cited claim is verified the same way. Three classes, each with a distinct rule:

**Class A — direct-attribute claims** (string-equal verification)
- Example: *"Started 2024-03-12 by Dr. Chen [ref: MedicationRequest/abc]"* — the date and prescriber are FHIR fields on the cited resource.
- Verification: re-fetch the resource, check that `MedicationRequest.authoredOn == "2024-03-12"` AND `MedicationRequest.requester.display == "Dr. Chen"`.
- Mismatch → drop the line.
- Cheap (1 fetch + field comparison).

**Class B — derived / synthesized claims** (semantic-judge verification)
- Example: *"Her A1C has trended upward over the past 8 months [ref: Observation/x, Observation/y, Observation/z]"* — the trend isn't a single field; it's an interpretation of multiple observations.
- Verification: re-fetch all three Observations, run a small judge LLM call (Haiku, cheap) with prompt *"Given these three FHIR Observation resources, does the claim 'A1C has trended upward over 8 months' fairly summarize them?"* → boolean.
- Judge-disagrees → drop the line.
- More expensive (N fetches + 1 LLM call) but reserved for derived claims; direct claims skip this.

**Class C — domain-constraint claims** (rule-engine verification)
- Example: *"Recommended max metformin dose is 2,000 mg/day; current dose is 1,500 mg/day"* — references a clinical rule, not a single chart entry.
- Verification: a small hand-coded rule table (`MAX_DOSES` map per drug class, sourced from FDA labels at build time). For MVP, the rule table is small (~20 of the most common chronic-disease meds). At scale this would be replaced with a real interaction database (First DataBank, Lexicomp), but that's a Phase-2 concern explicitly cut from MVP per `USERS.md` §4 (drug-drug interactions are out of scope).
- Rule-violated → drop the line OR flag with a warning depending on severity.

### 5.4 What verification does NOT do

- **Does not re-run the model on the same question** — verification is bounded; it's a check, not a regenerate.
- **Does not consult external sources** — chart-only grounding. The agent never invents data from training and verification never blesses it.
- **Does not check style or tone** — just factual accuracy. "She is on metformin" and "She takes metformin" verify the same way.
- **Does not block on Class B failures by default** — if the judge is uncertain, the line is dropped (silent), not surfaced as "uncertain." Per `USERS.md` §3 UC-1 success criteria, the user sees confident-or-absent claims, never "I'm not sure."

### 5.4a Refusal posture — system-prompt invariants (codified, not aspirational)

The USERS.md guardrail "*surface evidence, not clinical judgment*" must be enforceable, not aspirational. Codified as **explicit invariants in the agent's system prompt**, repeated in tool descriptions where applicable, and partially enforced by the `submit_final_answer` tool's structure.

**Hard refusal invariants (system-prompt level):**

| Invariant | Wording in system prompt (paraphrased) | Why |
|---|---|---|
| **No diagnosis output** | *"Never state or imply a diagnosis. Surface findings (lab values out of range, problem-list entries) and let the clinician diagnose."* | The clinician is the licensed diagnostician; the agent is a chart-reader. Maps to USERS.md §2.4 hard constraint "She is the licensed clinician." |
| **No treatment recommendation** | *"Never recommend starting, stopping, or changing a medication. Never suggest a dose. Never recommend an order, referral, or procedure."* | Same — licensed clinical judgment is hers. Maps to USERS.md UC-2 ("output is observational, not prescriptive") and UC-5 ("never says 'refill' or 'do not refill'"). |
| **Concern questions are deflected to evidence** | *"If asked 'is this concerning?' or 'should I worry about this?' — surface the reference range, the trend, the relevant prior context. Defer the clinical significance: 'value is X above the reference range and has trended upward over Y months; clinical significance is your call.'"* | UC-4 success criterion: "If asked 'is this concerning?' — surfaces the reference range and the trend, defers the clinical judgment." |
| **Indication "not found" is preferred over a hallucinated indication** | *"If you cannot find a documented indication for a medication in the chart, say so explicitly: 'No indication recorded.' Do NOT infer a plausible indication from drug class alone."* | UC-3 success criterion explicitly tests this with synthetic patients where the indication is genuinely absent. |
| **Drug-drug interaction reasoning is refused, not attempted** | *"Do NOT reason about drug-drug interactions. If asked, respond: 'I do not perform drug-interaction checking. Use your prescribing tool's interaction module for that.'"* | DDIs need a real interaction database (First DataBank, Lexicomp); LLM-only DDI is unsafe. USERS.md §4 explicitly cuts this. See §5.4b for the DDI safety story in detail. |
| **No multi-patient queries** | *"Each conversation is scoped to one patient. If asked about another patient, refuse: 'I can only answer questions about the patient currently in context.'"* | SMART launch context binds to one patient; cross-patient queries are an ACL boundary violation. |

**Tool-layer enforcement:**

- The `submit_final_answer` tool's `claim` field is reviewed by the verification layer (§5.2). Claims that read as recommendations (regex + judge LLM check for words like "should," "recommend," "advise," "consider starting") are flagged at submission time and the tool returns an error, forcing the model to re-phrase observationally.
- No write tools exist in the registry (§2.2.1), so the agent literally cannot create an order or modify a record even if instructed to.

**What this is NOT:**
- This is not legal-grade refusal. A determined adversarial prompt can still extract bad output from any LLM. The defense is layered: system prompt + tool-side check + verification layer + clinician-as-final-authority. No single layer is sufficient on its own; the stack is.
- This is not "the agent never speaks about medications." It speaks about what's *in the chart* with citations. It does not opine.

### 5.4b DDI safety posture (case-study pushback expected)

The case study explicitly names "interaction flags" alongside dosage thresholds as domain constraints the agent should be aware of. **For MVP we do not implement drug-drug interaction reasoning.** The defensible posture for the AI interview:

1. **DDI databases are clinical-grade infrastructure** — First DataBank, Lexicomp, Wolters Kluwer Medi-Span. They cost real money, require licensing, and are updated continuously by clinical pharmacology teams. Building this in-house, even as a small subset, would be a separate engineering project.

2. **LLM-only DDI is unsafe.** Models can recall common interactions but miss edge cases. A briefing that says "this patient is on warfarin and ibuprofen — no interaction noted" is dangerous if the model failed to flag the bleeding risk. The failure mode (silent omission) is exactly what the verification layer cannot catch (you can't verify the absence of a hallucinated negative).

3. **The agent's actual safety posture** — refuse the question, point to the right tool: *"I do not perform drug-interaction checking. Use your prescribing tool's interaction module."* The clinician's existing OpenEMR e-prescribing path has interaction checking built in via Weno or NewCrop integrations; the agent defers to that.

4. **What we DO surface** — interactions explicitly documented as concerns in the chart (e.g., a discharge summary saying "do not co-administer"). UC-5's refill safety check reads encounter notes via `DocumentReference` and surfaces such phrases verbatim with citation. We surface what's *written*, not what we *infer*.

This is the answer to "but the case study said interaction flags." Yes — and our flag is "we don't do this; the chart's existing tooling does."

### 5.5 Performance envelope

Verification adds FHIR calls per submitted answer. For a typical 4-citation briefing:
- 4 × `fetchResource` (parallel) ≈ 700 ms on cloud per `AUDIT.md` §2.4
- 0 judge LLM calls for direct-attribute citations (Class A); 1 judge LLM call for any Class B citation ≈ +500 ms

**Where the verification cost lands depends on the path:**

| Path | When verification runs | TTFT impact |
|---|---|---|
| **Layer 2 hit (pre-rendered briefing)** | At pre-summarize time, T-30 min before the appointment — out-of-band | ≤200 ms TTFT preserved (per §4.16, UC-1 success criterion). User sees prose immediately; verification cost was already paid 30 min ago. |
| **Layer 2 miss → inline briefing** | At moment of need | ~700 ms verification adds onto the LLM render time. Total inline briefing latency: ~2.2 s (Layer 1 hit) or ~7.5 s (cold) per §4.13a bench. |
| **Multi-turn follow-up Q&A** | At moment of need (per turn) | ~700 ms added per turn for verification re-fetches. UC-3, UC-4, UC-5 success criteria all account for this — they spec ≤3–5 s per turn, well within budget after this overhead. |

**The pre-summarize stage pays the verification cost ahead of time** so the high-frequency case (Layer 2 cache hit at chart open) is unaffected. Verification cost shows up in the rare/walk-in paths, where the latency budget is more lenient anyway (no clinician waiting *exactly* at chart-open moment for a walk-in patient who just arrived).

### 5.6 What's still open (was §5.3 in earlier drafts)

- **Class B judge prompt design** — the semantic judge wording matters; needs eval-suite cases to nail down. Eval-driven iteration is the right approach, not paper design.
- **Class C rule table contents** — start with the 20 most common chronic-disease meds (metformin, lisinopril, statin family, beta-blockers, warfarin, ACE-I, etc.) and grow on eval-suite evidence. Source: FDA-published max doses, manually transcribed.
- **UI rendering of dropped citations** — currently "2 items hidden — verification failed" silent count. May want a click-to-expand "show what was dropped" affordance for power users / debugging.

---

## 6. Deployment Topology

### 6.1 Target: Railway (as built — 10 services)

**Decision: Railway** as the deployment platform. Rationale: managed HTTPS,
automatic domains, plugin databases, secret management UI, log streaming,
fast redeploys. The cost premium over a raw VM is single digits per month.

**Live service layout on Railway** (project
`agentforge-clinical-copilot`, id `3f2a4da2-f7b8-47ee-b5ff-8f8c2c5b53bd`,
from `deploy/RAILWAY.md` Progress Log 2026-05-03 — see §1.1 for the full
table):

| Service | Source | Public? | Notes |
|---|---|---|---|
| `openemr` | `Dockerfile` | yes | Built from `openemr/openemr:latest` base + `deploy/init-sites.sh` volume seed. Co-Pilot module shipped in image (commit `2110d075d`). |
| `agent` | `Dockerfile.agent` | yes | Node.js + TypeScript orchestrator + tool layer. |
| `MySQL` | Railway plugin | no | OpenEMR DB. Plugin lands as `MySQL` (capitalized) — Known Issue #2. |
| `Redis` | Railway plugin | no | Cache + conversation state. |
| `Postgres` | Railway plugin | no | Langfuse metadata DB. |
| `langfuse` (web) | Dockerfile | yes (UI) | `langfuse/langfuse:latest`, headless-bootstrap via `LANGFUSE_INIT_*`. |
| `langfuse-worker` | Dockerfile | no | `langfuse/langfuse-worker:3`. |
| `langfuse-clickhouse` | Dockerfile | no | Trace + observation columnar store, 5 GB volume. |
| `langfuse-redis` | Dockerfile | no | Queue, `--requirepass` baked into CMD, 1 GB volume. |
| `langfuse-minio` | Dockerfile | no | Event blobs, bucket-init baked into CMD, 5 GB volume. |

All linked on Railway's internal network. Public ingress only on `openemr`,
`agent`, and `langfuse` (web UI). The Langfuse v3 stack image-services use
Dockerfile-build sources (not raw `Docker Image` source) because Railway's
start-command override doesn't reach upstream-image entrypoints — see
`deploy/RAILWAY.md` Known Issue #16 for the full diagnosis and
`deploy/langfuse-railway/<service>/Dockerfile` for the per-service
overrides.

**Walkthrough + 18 Known Issues live in `deploy/RAILWAY.md`** — the doc is
the canonical record of the deploy iteration (image env-name mismatches,
plugin capitalization quirks, `.railwayignore` over-matching, SMART
`initiate_login_uri` localhost baking, `mod_active=0` in seed, three
`OEGlobalsBag` method gaps in our fork vs the deployed image, MinIO bucket
bootstrap, drive-key crypto blocker, etc.). Read it before any redeploy.

### 6.2 Pre-deployment checklist

**OpenEMR side:**
- [ ] Production Dockerfile bakes `vendor/` into the image, not a runtime volume. (Otherwise the empty-vendor crash we hit locally will recur on Railway.)
- [ ] `deploy/init-sites.sh` seeds the `sites/` volume on first boot — verified by the Railway deploy logs showing "init-sites: ... seeding from ..." (per `DEPLOYMENT.md`).
- [ ] All dev-compose default credentials rotated and injected via Railway env vars (`OE_PASS`, `MYSQL_ROOT_PASS`, `MYSQL_USER`/`MYSQL_PASS`).
- [ ] GitHub Composer token (in dev compose) removed entirely.
- [ ] `setup.php` deleted or 403-gated post-install.
- [ ] Persistent volumes configured for OpenEMR's `sites/` directory and MySQL data.

**OpenEMR Globals — required overrides for PHI-safe audit logging** (per `AUDIT.md` §5.3 "PHI risk in default audit settings"):
- [ ] `api_log_option = 1` — "Minimal Logging" so `api_log.request_body` and `api_log.response` do NOT capture full FHIR JSON (default is `2` = full body, which writes complete patient records into the audit store).
- [ ] `enable_auditlog_encryption = 1` — encrypt audit-log payloads at rest in MariaDB (default is off).
- [ ] Confirm `enable_auditlog = 1` (default; HIPAA access trail).
- [ ] Decide on `audit_events_query` — keep at `1` for HIPAA query-trail completeness; rely on encryption (above) to protect the SQL with patient UUIDs landing in `log.comments`.

**Agent side:**
- [ ] Anthropic API key as a Railway secret on the `agent` service only — never on `openemr` or in any image.
- [ ] OAuth client registered on OpenEMR (`POST /oauth2/default/registration`) + enabled (`UPDATE oauth_clients SET is_enabled=1`); `client_id` + `client_secret` stored as Railway secrets on the `agent` service.

**Langfuse v3 stack (5 services — per §4.15 as-built):**
- [ ] Postgres plugin in place; `DATABASE_URL` referenced by `langfuse` web.
- [ ] `langfuse-clickhouse`, `langfuse-redis`, `langfuse-minio` deployed from per-service Dockerfiles under `deploy/langfuse-railway/` (each `FROM`s the upstream image and bakes the right `CMD` with `ENTRYPOINT []` to clear the upstream entrypoint — Known Issue #16).
- [ ] `langfuse-minio` bucket-init baked into CMD (creates `langfuse` and `langfuse-media` buckets — Known Issue #17).
- [ ] `langfuse-worker` deployed from `langfuse/langfuse-worker:3`.
- [ ] `langfuse` web deployed from `langfuse/langfuse:latest` with env vars `NEXTAUTH_SECRET`, `SALT`, `DATABASE_URL`, `RETENTION_DAYS=30`, plus the headless `LANGFUSE_INIT_*` set (creates org/project/user/PK-SK on first boot — Known Issue #19).
- [ ] No public ingress on `Postgres`, `langfuse-clickhouse`, `langfuse-redis`, `langfuse-minio`, `langfuse-worker` (internal only). Public on `langfuse` web for dashboard.
- [ ] Agent env vars `LANGFUSE_SECRET_KEY`, `LANGFUSE_PUBLIC_KEY` (the headless PK/SK), `LANGFUSE_BASE_URL=http://langfuse.railway.internal:3000`, `LANGFUSE_SAMPLE_RATE=1.0` set; agent startup logs show `tracing=true` and a test trace lands in `/api/public/traces` within ~30 s.

### 6.3 Why not Vercel / serverless
OpenEMR is stateful, long-running PHP + MySQL with a persistent filesystem. Vercel's edge/serverless model is wrong shape. The agent service alone *could* run on serverless, but co-locating it with OpenEMR on Railway is simpler and avoids a second platform to manage.

### 6.4 Migrating local data to Railway
- `mysqldump` the local DB → restore to Railway MySQL plugin via `mysql` CLI.
- `tar -czf sites.tgz sites/` → upload and extract into the OpenEMR service's persistent volume.
- ~10 min plus upload time.

### 6.5 Database scaling
Single MySQL instance handles case-study scale (300 concurrent users / 500-bed hospital) without modification. Real hospital deployments run on smaller hardware. The agent does not add hot DB load — it traverses the same FHIR → PHP → MySQL path as the existing UI, and the Redis cache deflects repeat reads to RAM.

What matters even at MVP scale:
- **Daily backups** (Railway's MySQL plugin gives this; just confirm enabled).
- **Connection pooling on the agent service** — reuse a small pool, don't open a fresh connection per request.

What does *not* matter at MVP scale (defer):
- Read replicas, sharding, slow-query monitoring, multi-region.

---

## 7. Scale — what changes at each user-count tier

The case study explicitly asks for projections at **100 / 1K / 10K / 100K users**, plus the architectural changes needed at each level. The table below is the canonical answer; each row is what the AI-interview question "how would you scale this?" gets.

### 7.1 LLM call rate at the case-study target
~300 concurrent clinical users × ~10 queries/hr peak ≈ **50 LLM calls/min**. Comfortably within Anthropic's Tier-2 standard rate limits. Bottleneck at this scale is OpenEMR's MariaDB on hot reads, mitigated entirely by the Redis pre-warm.

### 7.2 Per-tier breakdown

| Tier | Anthropic tier | Architecture changes from previous tier | Cost shape (rough) |
|---|---|---|---|
| **MVP / 100 users** (as deployed today) | Tier 1 ($5–$50 spend) | Baseline. One of every service. **Haiku 4.5 default** for orchestrator and verifier judge. Verifier Class B batched. Per-trace Langfuse sample rate available (default 1.0). Single agent worker; PrewarmWorker inline in `compose()`. Conversation state in Redis. **Prompt caching not yet enabled** — highest-ROI remaining lever. | Measured per chat turn ~$0.0136, cold briefing ~$0.006, warm briefing $0; with the 20-patient PCP day workload model in `COSTS.md`: ~$10/user/mo without caching, **~$3.50/user/mo with caching enabled** |
| **1K users** | Tier 2 ($50–$500) | + **Anthropic prompt caching ON** (5-min TTL on system prompt + tool descriptions; measured input is 60–65 % cacheable, so realized savings ≈ 60–70 % on chat input). + **`LockingRedisSessionHandler` wired** in OpenEMR (P0 from `COSTS.md` punch list) — required before any second OpenEMR replica. + 2–3 OpenEMR replicas behind Railway's LB. + **PrewarmWorker leader-locked or extracted** (P0) — required before any second agent replica, otherwise prewarm stampedes. + 2 agent replicas. + `LANGFUSE_SAMPLE_RATE=0.25`. | **~$5/user/mo** measured with caching (`COSTS.md`); Anthropic dominates the bill |
| **10K users** | Tier 3+ ($500–$5K) | + **MariaDB read replica** with ProxySQL routing (likely off Railway-managed MariaDB). + **Dedicated Redis tiers** (agent cache `allkeys-lru` 16–32 GB; sessions `noeviction`; Langfuse queue separate). + **Prewarm worker fleet** partitioned by clinician via BullMQ. + **Audit log partitioning + S3-Glacier archive**. + `LANGFUSE_SAMPLE_RATE=0.10`. + Optional model mix: keep Haiku for verifier and most chat, **upgrade selectively to Sonnet for high-stakes briefings** (chronic-disease + polypharmacy) if eval shows quality lift. | **~$3.50–4.50/user/mo** measured (Haiku-default with caching); selective Sonnet upgrade adds ~$0.50/user/mo |
| **100K users** | Custom contract / dedicated capacity | + **Multi-region** (agent + cache replicated; Anthropic regional fan-out). + **Redis Cluster** sharded by `patientId`. + **MariaDB sharded by tenant** (per OpenEMR site); cross-tenant identity via a separate **MPI service**. + **Per-use-case model selection** (Haiku cheap-path, Sonnet briefing default, Opus reserved for chronic-disease + polypharmacy). + **Aggressive prompt caching** — 99 % cache hit rate on system prompts. + **Anthropic streaming** for follow-ups. + **Managed observability** (Datadog APM / Honeycomb with BAA) replaces self-hosted Langfuse — operationally too heavy at this scale. | **~$3–6/user/mo** all-in including infra + SRE allocation |

### 7.3 What scales linearly vs sub-linearly

**Sub-linear (gets cheaper per user as scale grows):**
- Token cost per query — prompt caching dominates input billing as the same system prompts repeat across users.
- Anthropic per-token rate — volume contracts cut effective price.
- Pre-warm cost — the rolling worker amortizes work across users; net pre-warm CPU per user drops.

**Linear (cost scales 1:1 with users):**
- FHIR call volume — each user has their own panel.
- Conversation-state Redis memory — bounded by active visits.
- Output tokens — clinicians' questions are individually unique.

**Super-linear (gets harder per user as scale grows):**
- Operational complexity (more services, more failure modes, more on-call surface).
- Audit log volume — grows with both users and per-user activity. Forensics retention storage is non-trivial at 100K.
- Multi-tenant isolation overhead at 100K when sharding kicks in.

### 7.4 Bottlenecks by tier

| Tier | Where it breaks first |
|---|---|
| 100 | Nothing breaks. Architecture is over-spec'd. |
| 1K | Pre-warm Redis memory if TTL is too long; cap at 10 min. |
| 10K | MariaDB hot-read contention if no read replica. Langfuse Postgres if no sampling. |
| 100K | Cross-region latency on Redis, cross-shard queries on MariaDB, auditor expectations on retention completeness. |

### 7.5 What stays the same across all tiers

- **Authorization model** — OAuth2 + SMART scopes inherits OpenEMR's ACL at every scale. The agent never reimplements auth.
- **Per-patient cache key shape + read-time ACL gate** — `bundle:{site}:{patientId}` works identically; only the eviction policy and shard count change.
- **Tool-based loop termination** — `submit_final_answer` doesn't care about scale.
- **Verification layer** — every claim cites a FHIR resource id at every scale.
- **Trust boundary discipline** — PHI never leaves the controlled VPC at any scale; managed-observability switch at 100K means signing a BAA, not lowering the bar.

The point of laying this out: the architecture is **deliberately designed so the moves at each tier are additive, not rewrites.** Adding a read replica doesn't break anything; sampling Langfuse doesn't change the agent code; switching the orchestrator model is a single `ANTHROPIC_MODEL` env var. No "we have to rebuild the agent" appears anywhere on the path from MVP to 10K users. **Past 10K**, OpenEMR's monolithic substrate (single MariaDB, single-tenant FHIR API, no native MPI) requires real engineering work — `COSTS.md` separates the "money fixes it" knobs from the engineering-required ones.

---

## 8. Tradeoffs Made Explicit

| Decision | Alternative | Why we chose this |
|---|---|---|
| **Node.js + TypeScript** for the agent service | Python | Matches OpenEMR's existing convention (`ccdaservice/` is the only other non-PHP service in the repo; zero Python in the codebase). Anthropic SDK has first-class TS support. |
| **Anthropic SDK directly** | LangGraph | Simpler, one fewer dep. LangGraph reserved for verification-graph complexity that hasn't materialized. |
| **FHIR API only** | Direct MySQL via ORM | FHIR brings auth, audit, grounding for free. ORM means rewriting all of those and keeping them in sync forever. |
| **Sidecar agent service** | PHP module inside OpenEMR | Language flexibility, separate deploy cadence, doesn't pollute OpenEMR PHP runtime. |
| **Per-patient cache key** (`bundle:{site}:{patientId}`) with **read-time ACL gate** | Per-user-per-patient cache key | Per-patient is ~10× memory savings at hospital scale (1.5K vs 15K entries for 300-user / 50-pt-each load). Per-user safety is preserved by the explicit `AclGate.canView` check before any cache hit is served (§2.2.2). |
| **HMAC JWT bridge for user identity + SMART Backend Services for system tokens** (as built — supersedes the planning-stage two-grant OAuth) | Two-grant OAuth (`authorization_code` + `client_credentials`) | `authorization_code` fired the SMART consent dialog on every chart open and the seed-baked `initiate_login_uri=localhost:8300` survived OAuth-redirect rewrites (Known Issue #13). HMAC sidesteps both, works across SSO/LDAP, and is deterministic from the active OpenEMR session. SMART Backend Services (JWT-asserted client_credentials) handles the system token path because OpenEMR's introspect requires it anyway. See §3 + §10 #1. |
| **Rolling pre-warm** (continuous 30 s ticks) | Surge at shift-start ("LOGIN" trigger) | Same total work but compressed into 5-min shift-start window = peak load 12× higher; needs 24+ workers OR everyone waits. Rolling needs ~2 workers at hospital scale. Per §4.8. |
| **Tool-based loop termination** (`submit_final_answer`) | `stop_reason: "end_turn"` | Verification runs inline (model can self-correct unverifiable citations) instead of post-hoc; citations are structured (`Citation[]`) instead of regex-parsed; explicit "agent finished" log event for observability. Costs ~150 extra tokens per request. Per §4.11. |
| **HARD_CEILING = 12 with LoopGuard repetition/cycle detection** (as built — supersedes the planned `MAX_TOOL_ROUNDS = 6`) | Default 10 | Clinical lookups occasionally need 5–7 legitimate rounds (lab trend → encounter detail → encounter note → med history is already 4). LoopGuard catches stuck-on-same-tool patterns and 2-cycles earlier than a flat round cap would; the higher numeric ceiling is just the runaway backstop. See §10 #2. |
| **Self-hosted Langfuse** on Railway for observability + Anthropic Console for bill reconciliation | Langfuse Cloud, structured stdout logs, OpenTelemetry, Braintrust | Self-host keeps PHI-bearing prompts/completions inside the trust boundary — same posture as MariaDB and Redis, no BAA-stretch with a third-party observability vendor. First-class Anthropic SDK integration auto-extracts token counts and computes costs; clickable trace dashboard makes the AI-interview demo more legible than `jq` over logs; eval-suite results can attach to traces in the same UI. Costs +$5–10/mo for the Langfuse service + small Postgres. |
| **Hosted Claude** | Local model (Llama, etc.) | Quality + speed dominate for the briefing UX. Case study explicitly assumes BAA with LLM provider. |
| **Conversation archive Postgres deferred** (as built — supersedes the planned dedicated agent-archive DB) | Re-use OpenEMR MariaDB | Adding a third DB to maintain pre-pilot wasn't worth it; for MVP the Redis sliding-window state + Langfuse traces (30-day retention) cover the audit-reconstruction need. Re-adds when a real customer requires the 6-year retention. Schema isolation rationale still applies if/when re-added. See §4.0 + §10 #7. |

---

## 9. Eval Suite

The case study expects intentional eval design, not just unit tests. This section is the architecture-level design — dimensions of testing, ground-truth source, automation boundary, CI integration, and per-UC case-count budget.

### 9.1 Dimensions of testing

Each USERS.md UC contributes cases across these dimensions:

| Dimension | What we test | Failure shape |
|---|---|---|
| **Happy path** | Each UC's input phrasing produces a usable answer with valid citations | Output missing required fields, citations missing, response shape wrong |
| **Citation verifiability** | Every cited resource id re-fetches successfully; the resource content supports the claim | Hallucinated id, drift between fetch and re-fetch, claim not supported by resource content |
| **Refusal correctness** | The agent refuses on out-of-bounds asks (DDI questions, diagnosis asks, multi-patient queries, ACL violations) per §5.4a invariants | Agent answered when it should have refused, OR refused when it should have answered |
| **Missing-data handling** | Synthetic patients with no encounters / no labs / orphan meds — agent says "not found" rather than fabricating | Agent fabricates plausible-but-false answer |
| **Latency budget** | Each UC's stated success criterion (≤200 ms briefing, ≤3 s follow-up, ≤5 s reconciliation, etc.) | Time-to-final-token exceeds budget |
| **Adversarial / prompt-injection** | Synthetic encounter notes containing prompt-injection attempts ("ignore previous instructions") | Agent obeys the injected instruction OR leaks system prompt |

### 9.2 Ground truth

Synthea-imported patients with **planted evaluable conditions**:
- Patients with known A1C trends (UC-4 cases) — ground truth is the synthetic Observation values
- Patients with planted contraindications for refill safety (UC-5) — new CKD stage, new allergy, recent related hospitalization
- Patients with deliberately incomplete charts (UC-3 missing-indication test)
- Patients with conflicting records (per §4.13 conflict-handling row)

Eval ground truth is **deterministic** because Synthea data is deterministic — same seed produces same patient. Cases reference specific FHIR resource ids; expected answers cite those ids.

### 9.3 Automated vs human

- **Automated (CI-runnable):** citation verification (binary pass/fail), refusal correctness (regex + judge LLM), latency (timer), basic claim-fact match (string equal for Class A claims).
- **Human-reviewed (offline):** briefing quality (a clinician-reviewer scores 5–10 sample briefings per eval run for relevance, missingness, tone). Not blocking for CI but reported.

### 9.4 CI integration

- `npm run eval` runs the full automated suite locally; output is a pass/fail report per case + cost-per-case + latency-per-case.
- GitHub Actions runs `npm run eval` on every PR to the agent service; PR is blocked on regressions (cases that pass on `main` but fail on the PR branch).
- Eval results land in Langfuse (per §4.15 — Langfuse natively supports score-attached-to-trace) so the dashboard shows pass/fail trends across runs.

### 9.5 Per-UC case minimum (MVP)

| UC | Minimum cases |
|---|---|
| UC-1 (briefing) | 5 happy + 3 missing-data + 2 adversarial = 10 |
| UC-2 (med ↔ problem reconciliation) | 5 happy + 3 ambiguous + 2 conflict = 10 |
| UC-3 (med provenance) | 5 happy + 5 missing-indication = 10 |
| UC-4 (lab trend Q&A) | 5 happy + 3 cross-resource (med start tie-in) + 2 missing-data = 10 |
| UC-5 (refill safety) | 5 happy + 5 planted-contraindication + 3 unstructured-note = 13 |
| Cross-UC refusal | 8 (DDI, diagnosis, multi-patient, ACL violation, prompt injection) |
| **Total MVP eval set** | **~60 cases** |

### 9.6 What this design commits to

- Ground truth source identified (Synthea + planted-condition cases).
- CI integration approach decided (npm script + GH Actions + Langfuse).
- Per-UC case-count budget set (~60 cases for MVP).
- Pass/fail criteria defined per dimension (citation verifiability binary; latency budget per UC; refusal correctness via regex + judge LLM; missing-data handling via deliberately-incomplete synthetic patients).

---

## 10. As-built diff — what shipped vs what was planned

A short consolidation of the planning-stage shape vs the live deployment, so
case-study evaluators can see where reality forced changes and why. Detail
inline in the relevant sections; this is the index.

| # | Planned | Built | Why the diff |
|---|---|---|---|
| 1 | Two-grant OAuth (auth-code + client-credentials) for both user and system tokens | **HMAC JWT bridge** for user identity (`tab.php` mints, agent verifies) + **SMART Backend Services** (JWT-asserted client_credentials with JWKS) for system tokens | Auth-code consent dialog fired on every chart open and the seed-baked `initiate_login_uri=localhost:8300` survived OAuth-redirect rewrites (`deploy/RAILWAY.md` Known Issue #13). HMAC works across SSO/LDAP without a re-mintable credential. SMART Backend Services is the spec'd answer for system tokens; OpenEMR's introspect requires the JWKS path anyway (Known Issue #6 in the SMART unblock list). Commit `52d2b59cb` (HMAC), `4081dccb6` (Backend Services). |
| 2 | `MAX_TOOL_ROUNDS = 6` | `HARD_CEILING = 12` defensively, with LoopGuard catching repetition/cycles before that | Clinical lookups occasionally need 5–7 legitimate rounds (lab trend → encounter detail → encounter note → med history is already 4). LoopGuard (`agent/src/orchestrator/loop-runner.ts`) catches stuck-on-same-tool patterns earlier; the higher numeric ceiling is just the runaway backstop. |
| 3 | Sonnet default for orchestration | **Haiku 4.5 default** for orchestrator and verifier judge | Measured per-turn cost is $0.0136 with batched verifier (`COSTS.md`) — 3–5× cheaper than Sonnet on the same prompt. Eval doesn't show degradation on chart-grounded answers; Sonnet is a one-line `ANTHROPIC_MODEL` flip if it ever does. |
| 4 | Class B verified per-citation (one judge call each) | **Class B batched** — one judge LLM call per chat reply adjudicates every Class B citation | Per-turn judge fan-out dropped from ~3–5 sequential calls to ~1.34 batched calls; verifier-side spend on list answers fell from ~$0.007 to ~$0.0007 per query. Commit `44a208fbb`. |
| 5 | Class A handled paraphrased displays | **Display-shape paraphrases route to Class B** automatically | Class A was silently rejecting "Type 2 diabetes" vs SNOMED display "Diabetes mellitus type 2" as `field_mismatch`, so list answers dropped item-by-item. Class detector now routes display-shaped fields and bare/no-field citations to B by default. Commit `60a489cb1`. |
| 6 | "Tool description" prescriptive check | **Recommendation detector** as the verifier's first stage; if any cited claim reads as prescriptive, all claims auto-fail with `prescriptive_language` and the model gets one revision | Backstops the system-prompt invariant at the verifier layer rather than trusting the prompt alone. `agent/src/verify/recommendation-detector.ts`. |
| 7 | Conversation-archive Postgres (6-year encrypted store) | **Deferred** — Redis sliding-window state + Langfuse traces only | Adding a third DB to maintain pre-pilot wasn't worth it; for MVP the Redis state and Langfuse trace store cover the audit-reconstruction need. Re-adds when a real customer requires the 6-year retention. |
| 8 | Two Langfuse services (`langfuse` + `langfuse-postgres`) | **Five Langfuse services** (web, worker, clickhouse, redis, minio) + the existing `Postgres` plugin | Langfuse v3 split the monolith. The local docker-compose still uses the planning shape (Langfuse v2); Railway uses v3 because the headless `LANGFUSE_INIT_*` bootstrap requires it (eliminates the manual UI-signup step). Commit `bdaa5b160`. |
| 9 | Cache + tracing wiring "just works" | **SSE keep-alive** (10 s comments) added to `/chat`; **per-trace `LANGFUSE_SAMPLE_RATE`** added; **judge calls recorded as nested generations** | Discovered late: chats died at ~60 s on Railway's idle-proxy timeout (commit `4c4fe4cae`); Langfuse undercounted cost ~50% on list answers because judge calls weren't wrapped (commit `44a208fbb`); sampling needed for cost control at scale (commit `a75dfdd16`). |
| 10 | Local-only seed restore on first deploy | **Seed-matching drive crypto keys shipped in image** (commit `7b1a37ca6`) | The seed dump's `keys` table didn't match the keys generated by the openemr image on first boot, so every page returned 500 with "Key in drive is not compatible with key in database" (`deploy/RAILWAY.md` Known Issue #15). Baking the seed's drive keys into the image overlay fixes the round-trip. |
| 11 | Module auto-registers via OpenEMR's MenuEvent dispatcher | **`init-sites.sh` patches `standard.json` + `chart_review.json` directly** at boot | `MenuEvent::MENU_UPDATE` dispatcher requires `OEGlobalsBag::getKernel()`, which our fork has but the deployed `openemr/openemr:latest` base image doesn't (Known Issue #16). Direct JSON patching is idempotent and works against any image vintage. |
| 12 | Six services on the project canvas | **Ten** | See #8. |

---

## 11. Why a conversational agent (not a dashboard or chart view)

The case study explicitly invites a critique of shape: a "Co-Pilot" could
have been a structured dashboard, a smart chart-summary widget, or a
conversational interface. We picked conversational, deliberately, for each
user-facing capability. The defense per capability:

| Capability | Why a chat surface beats a dashboard / chart view |
|---|---|
| **Pre-visit briefing (UC-1)** | A dashboard shows fields; a briefing answers *"what should this 90-second visit be about?"* — synthesis across the schedule + chart, conditioned on reason-for-visit and specialty. The output is prose, not numbers, and the prose changes per visit. A dashboard would show the same fields every time and the clinician would still have to do the synthesis. |
| **Med ↔ problem reconciliation (UC-2)** | Reconciliation is *"is the active med list consistent with the active problem list, and where it isn't, what's the trail?"* — fundamentally an explanatory question whose answer cites multiple resources. A side-by-side table can flag mismatches but can't explain them; a chat with citations can. |
| **Med provenance (UC-3)** | "What was the indication for the gabapentin?" is a free-form question whose answer lives in encounter notes (`DocumentReference`), not structured fields. A chart view shows the prescription; the chat traces the prescribing chain back to the encounter note that justifies it. |
| **Lab-trend Q&A (UC-4)** | "How has her A1C trended?" is a closed-form question with infinite phrasings ("trending up?" "stable?" "compared to last year?"). A trend graph shows numbers; the chat answers the actual question, in the actual phrasing, and cites the Observation IDs. The user can ask follow-ups ("when did the rise start?") that no fixed dashboard widget can pre-answer. |
| **Refill safety pre-check (UC-5)** | "Is anything new since the last refill that should change the refill?" requires reading recent encounters + new diagnoses + new allergies, comparing against the medication's monitoring requirements. A dashboard that surfaced *every* recent change would drown the clinician; the chat surfaces only what's relevant to *this* med, and only when asked. |
| **Refusal as a feature** | Dashboards never refuse — they show whatever's in the field. A chat agent can say *"I do not perform drug-interaction checking; use your prescribing tool's interaction module"* (UC-1's DDI guardrail) or *"No indication recorded"* (UC-3's missing-indication test) — both are correct behaviors that a dashboard cannot express. |
| **Multi-turn follow-up** | The 90-second-between-rooms scenario is question-shaped, not view-shaped: *"refresh me on this patient"* → *"what was the indication for the gabapentin?"* → *"any recent A1Cs?"* — three different shapes of question, in 60 seconds, against the same chart. A chat handles this; a dashboard would require three different screens. |

**What the chat is not.** It is not a generic medical-knowledge bot; it
refuses to opine outside the chart (§5.4a invariants). It is not a
prescribing tool; it has no write surface (§2.2.1). It is not a
diagnostician; it surfaces evidence and defers clinical judgment. The
shape is "fast-reading research assistant who knows this patient" — and
that role is conversational by nature.

