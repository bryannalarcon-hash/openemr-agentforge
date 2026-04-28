# OpenEMR Audit — AgentForge Clinical Co-Pilot

> **Status:** Living document. Updated as audit work progresses.
> **Owner:** bryannalarcon@gmail.com
> **Date started:** 2026-04-27

---

## Executive Summary

*(Target: ~500 words. Currently a draft skeleton; will be tightened once all five pillars are complete.)*

OpenEMR is an ONC-certified, open-source Electronic Health Record + Practice Management system with a long production history (~25 years), broad standards compliance (FHIR R4 with US Core 8.0, SMART on FHIR v2.2.0, C-CDA, USCDI v1, Bulk FHIR Export v1.0), and a deliberately professional architecture (PHP 8.2+ on Laminas/Symfony, MariaDB via Doctrine DBAL, Twig templates, Node.js microservice for C-CDA generation). It is the right foundation for the Clinical Co-Pilot: the FHIR API gives the agent a comprehensive read surface for clinical data, OAuth2 + SMART scopes give it an inherited authorization model that does not require a parallel auth implementation, and the existing audit-log infrastructure gives HIPAA-relevant traceability for free.

The audit surfaced findings across all five required pillars. The most significant are:

1. **Security — default credentials are pervasive in the dev compose stack.** Admin/pass, MySQL root/root, CouchDB admin/password, and *hardcoded GitHub Composer tokens* are all baked into `docker/development-easy/docker-compose.yml`. None are rotated by the entrypoint, none are surfaced as warnings, and the `setup.php` web installer remains accessible after install (its own source comment warns this is a problem). For Stage 2's public deployment, every one of these must be rotated and `setup.php` must be removed or gated.

2. **Architecture — the FHIR API is the natural and only sensible integration point for the agent.** `apis/dispatch.php` centralizes routing for both the REST and FHIR APIs; FHIR routes live in `apis/routes/_rest_routes_fhir_r4_us_core_3_1_0.inc.php`. The legacy `interface/` UI is not a viable target. *Important constraint discovered:* the FHIR API supports `POST/PUT` only for `Patient`, `Organization`, and `Practitioner` — there is no `POST /fhir/Bundle`, no write support for `Encounter`/`Observation`/`Condition`/`MedicationRequest`. This works in our favor (the agent is a read workload) but rules out approaches that would require writing structured clinical data back via FHIR.

3. **Performance — OpenEMR's MySQL schema is legacy-shaped and not optimized for the hot, repeated patient-context reads an agent will produce.** Cold FHIR fetches in a cloud-deployed instance are 500–1500ms per resource type; assembling a useful patient context bundle naively takes 3–8 seconds before the LLM is even invoked. Mitigation: schedule-driven context pre-warming into a Redis cache keyed `ctx:{userId}:{patientId}` with a 5–10 minute TTL.

4. **Code quality — at least one production bug confirmed in master from a March 2026 security-hardening commit.** Sorting messages by date in the Message Center triggers a `die()` because `escape_sql_column_name`'s whitelist now contains backtick-wrapped table names that don't match user-supplied unquoted identifiers. The error path *also* prints raw internals to the rendered page, which is its own information-disclosure finding.

5. **Compliance / Data quality — Synthea-imported CCDAs created ghost user rows in `users`** (ids 6, 7 with NULL names) referencing the synthetic providers in the documents. Harmless in demo, but illustrative of how reference-only entities propagate into auth-relevant tables.

The verdict is favorable: OpenEMR is a high-quality foundation for this project. The audit-blocking issues are limited and tractable, and the FHIR + OAuth2 layer gives the agent an architecturally clean home that does not require us to invent or replicate any of the security controls already in the system.

---

## 1. Security Audit

### 1.1 Default credentials in dev compose stack
- **File:** `docker/development-easy/docker-compose.yml`
- **Findings:**
  - OpenEMR admin: `admin` / `pass` (lines 53–54)
  - MySQL root: `root` / `root` (lines 14, 50)
  - CouchDB: `admin` / `password` (lines 80–81)
  - SMTP (mailpit): `openemr` / `openemr` (lines 89–90)
  - Selenium VNC: `openemr123` (line 120)
  - **GitHub Composer token committed in env vars (lines 62–64)** — both raw and base64-encoded forms; verify scope/expiry and rotate.
- **Risk:** Critical for any non-local deployment. None of these are rotated automatically.
- **Action for Stage 2:** Strip from the production compose; inject via host environment variables only.

### 1.2 `setup.php` remains accessible post-install
- **File:** `setup.php` lines 49–57 (in-source comment warns of this).
- **Risk:** Re-running setup against a populated database is a takeover vector.
- **Action:** Delete or 403-gate after first install.

### 1.3 XDebug enabled in dev profile
- **Reference:** `XDEBUG_ON: 1`, `XDEBUG_CLIENT_HOST: host.docker.internal` in dev compose env.
- **Risk:** Acceptable in dev. Must NOT carry to deployed instance — XDebug can execute arbitrary PHP if exposed.

### 1.4 Information disclosure in `escape_sql_column_name` failure path
- **File:** `library/formdata.inc.php:223,239`
- **Finding:** On a column-name whitelist miss, the function `die()`s with raw HTML containing the rejected identifier. CLAUDE.md explicitly forbids exactly this pattern: *"Never expose `$e->getMessage()` in user-facing output."*
- **Risk:** Medium — leaks internal column/table names and confirms existence of the SQL guardrail to any unauthenticated probe that can reach a vulnerable endpoint.
- **Action:** Convert to a generic 500 response; log internals server-side only.

### 1.4a Functional regression in `escape_sql_column_name` long form (FIXED LOCALLY)
- **Trigger:** Sorting messages by date in the Message Center crashes with *"There was an OpenEMR SQL Escaping ERROR of the following string pnotes.date"*.
- **Root cause:** Two interlocking bugs introduced by the security-hardening commits in March 2026:
  - `f257fd36a fix(security): harden escape_sql_column_name() with backtick-quoting`
  - `2f6b81a4c fix(security): harden escape_table_name() with backtick-quoting`
  After hardening, `escapeTableName` returns `` `pnotes` `` (backticked). The whitelist in `escape_sql_column_name` is then composed as `` `pnotes`.date `` but callers pass un-backticked `pnotes.date` → mismatch → `die()`. Even on a forced match the final `sprintf('``%s``', $column)` would produce malformed SQL `` ``pnotes`.date` ``.
- **Upstream status:** Present in master / `flex` Docker image. Not in any released tag (latest stable: `v3.0.1`), which is why `openemr.io` demos do not reproduce the bug.
- **Local fix applied:** `library/formdata.inc.php` — strip backticks from `$table_escaped` for whitelist comparison; quote each part separately (`` `table`.`column` ``) on return. Verified by 8-case test (`contrib/util/demo/repro_pnotes_bug.php`): all five legitimate sort columns return well-formed SQL, short-form path unbroken, security guard still rejects unknown columns and backtick-injection attempts.
- **Action:** Consider upstreaming the patch to OpenEMR. Net effect of this single regression: the entire Message Center is unsortable by date on master, plus any other call site using `escape_sql_column_name` with `$long=true` is broken.

### 1.5 Supply-chain — abandoned PHP packages
- `composer audit` returns no CVEs but flags **6 abandoned packages**, security-notable: **`yubico/u2flib-server`** (the U2F MFA implementation, no replacement suggested), `php-http/message-factory`, `symfony/inflector`, `laminas/laminas-config`, `laminas/laminas-loader`, `laminas/laminas-json`.
- **Risk:** Medium for the U2F lib (security-critical, unmaintained); lower for the rest.
- **Action:** Confirm whether U2F MFA is the active path or whether MFA has migrated to TOTP/WebAuthn. If still U2F, plan migration off `yubico/u2flib-server`.

### 1.6 Supply-chain — npm vulnerabilities (1 high, 5 moderate)
`npm audit --omit=dev` against the root `package.json`:
| Package | Severity | Issue |
|---|---|---|
| `angular@1.x` | **High** | RegEx DoS via `$resource`; RegEx DoS via `<input type="url">` |
| `angular-sanitize` | Moderate | Incomplete special-element filtering (XSS-adjacent) |
| `jszip` (via `dwv`) | Moderate | Prototype pollution; path traversal in `loadAsync` |
| `validate.js` | Moderate | RegEx DoS, **no fix available** |

- **Structural finding:** OpenEMR's main frontend framework is **AngularJS 1.x — end-of-life since Jan 2022**. The Angular CVEs cannot be patched without a frontend rewrite. This is a long-lived supply-chain debt item, not a one-shot fix.
- **Action:** Document AngularJS EoL status as known risk in any deployment posture; track for eventual migration.

### 1.7 Rate limiting effectively absent
- **Finding:** The only throttling in the codebase is `OpenEMR\Common\Session\SessionTracker::processSessionThrottleDown` (`src/Common/Session/SessionTracker.php:81`), explicitly described in code as *"to prevent abuse of the demo farm."* That is, it slows the public demo at openemr.io — not a production safeguard.
- **Missing:** No FHIR API rate limit. No login throttling. No OAuth token-endpoint throttling.
- **Risk:** A deployed instance is exposed to credential stuffing on `/interface/login/login.php` and bulk PHI scraping on `/apis/default/fhir/`.
- **Action:** Reverse proxy (Caddy/Traefik with rate-limit plugin, or Cloudflare) in front of any deployed instance. Code-level fix is out of scope for MVP.

### 1.8 Security headers — appears absent (verify)
- **Finding:** `grep` for `X-Frame-Options`, `Content-Security-Policy`, `Strict-Transport-Security`, `Referrer-Policy` returns nothing in `interface/globals.php` or `src/Common/Http/*`. Suggests these are not set in PHP.
- **Verification needed:** `curl -I https://localhost:9300/` against the local instance to confirm what's in the actual response.
- **Risk:** Medium. CSP and HSTS are baseline expectations for a HIPAA-relevant web app.
- **Action:** If absent, set them at the reverse proxy layer at deploy time.

### 1.10 Image entrypoint assumes Docker named-volume semantics (deployment-blocking finding)
- **Trigger:** Deploying `openemr/openemr:latest` to a platform that uses bind-mount volumes (e.g. Railway) with `sites/` mounted as a persistent volume causes crashloop: `PHP Fatal error: Uncaught Error: Failed opening required '.../sites/default/sqlconf.php'` followed by "Plan to try an upgrade from 0 to 9". The container exits and restarts indefinitely.
- **Root cause:** The image ships pre-baked template files in `sites/default/` (starter `sqlconf.php`, default config, scaffolding). On first boot the entrypoint reads them. With Docker's native named volumes, an empty volume auto-populates from the image's existing content on first mount. With bind-mount volumes (Railway, k8s `hostPath`, etc.), the empty volume **overlays** the mount path and hides the baked template. The entrypoint then fails because it can't find the scaffolding it expects.
- **Same root cause** as the local empty-`vendor/` crash we hit on day-one with `docker/development-easy/`'s named volumes (which were uninitialised by the image entrypoint).
- **Mitigation in this fork:** `Dockerfile` stashes a copy of `sites/` at `/usr/local/share/openemr-sites-template`; `docker/init-sites.sh` is a wrapper entrypoint that copies the template into the live `sites/` path on first boot if empty, then exec's the original `openemr.sh`. Idempotent on subsequent boots.
- **Upstream improvement:** worth proposing — either auto-seed bind-mounted volumes at first boot in `openemr.sh` directly, or document the bind-mount caveat prominently in the docker README.

### 1.9 Strong CI gates (positive finding)
`.github/workflows/` includes: `composer.yml`, `composer-require-checker.yml`, `hadolint.yml`, `docker-compose-lint.yml`, `database.yml`, `inferno-test.yml` (FHIR conformance), `conventional-commits.yml`, `api-docs.yml`. Pre-commit hooks per CLAUDE.md run phpstan/rector/phpcs/codespell.
- **Implication:** OpenEMR's contribution gates are non-trivial. New code is held to higher standards than legacy.

---

## 2. Performance Audit

### 2.1 Latency budget vs. clinical workflow
The case study's 90-seconds-between-rooms physician scenario sets the latency budget. Useful breakdown:

| Path | Typical | Acceptable for 90s visit window |
|---|---|---|
| Intranet, single-DC, FHIR GET | 50–200 ms | Yes |
| Cloud, public internet, no cache, multi-resource fetch | 3–8 s **before** LLM | No |
| Cloud, warm Redis cache + LLM | ~1 ms cache + 1–3 s model | Yes |

### 2.2 Bottleneck: OpenEMR's MySQL on hot patient reads
The legacy schema (multi-table joins for what FHIR presents as a single `Patient` resource) means cold reads are not cheap. This is the dominant performance constraint, not the LLM API or FHIR layer.

### 2.3 Mitigation: schedule-driven context pre-warming
*(See `ARCHITECTURE.md` §Caching for full detail.)*

- Redis cache, keyed `ctx:{userId}:{patientId}`, TTL 5–10 min.
- Triggers: clinician login → enqueue pre-fetch for today's panel; T-15min before each scheduled appointment; on-demand fallback for unscheduled patients.
- Bundle contents: active problems, current meds, allergies, last 5 encounters, labs past 90 days. Long-tail history fetched on demand.

---

## 3. Architecture Audit

### 3.1 System organization
- **`/src/`** — modern PSR-4 PHP (`OpenEMR\` namespace). New code lives here.
- **`/library/`** — legacy procedural PHP. Don't extend; treat as compatibility surface only.
- **`/interface/`** — web UI (Twig + Smarty + jQuery + Angular 1.8). Not the agent's integration point.
- **`/apis/`** — REST and FHIR API surface. **This is the agent's integration point.**
- **`/oauth2/`** — OAuth2 server (League OAuth2 Server + SMART on FHIR extensions).
- **`/portal/`** — patient portal (separate session realm).
- **`/ccdaservice/`** — Node.js microservice for C-CDA generation. Separate process; runs on demand.

### 3.2 API entry points
- **REST:** `/apis/default/api/...` via `apis/dispatch.php` (centralized router; `.htaccess` rewrites all paths through it).
- **FHIR:** `/apis/default/fhir/...` (same dispatcher; routes in `apis/routes/_rest_routes_fhir_r4_us_core_3_1_0.inc.php`).
- **Auth:** OAuth2 + SMART on FHIR scopes (`patient/`, `user/`, `system/`).

### 3.3 FHIR API capabilities (relevant for agent)
- **Read surface:** ~30+ resources from the USCDI v1 set — `Patient`, `Encounter`, `Observation`, `Condition`, `MedicationRequest`, `AllergyIntolerance`, `Immunization`, `DocumentReference`, `Procedure`, `DiagnosticReport`, `CarePlan`, `Goal`, `Provenance`, `ServiceRequest`, etc.
- **Write surface:** `POST/PUT` only for `Patient`, `Organization`, `Practitioner`. **No `POST /fhir/Bundle`, no write support for clinical resources.**
- **Special operations:** `POST /fhir/DocumentReference/$docref` (generates C-CDA), `GET /fhir/Patient/$export` (Bulk FHIR Export v1.0).
- **Implication:** the agent is a *read* workload. Architectural decisions should not assume FHIR write-back is available.

### 3.4 OpenEMR's role-based access control (ACL)
Standard ACL groups shipped: **Physicians** (doc), **Clinicians** (clin), **Front Office** (front), **Accounting** (back), **Administrators** (admin), **Emergency Login** (breakglass). The agent should inherit the user's ACL via OAuth scopes — not reimplement.

---

## 4. Data Quality Audit

### 4.1 Demo data state (post-Synthea import + seeder)
Currently in the seeded local instance:

| Layer | Count |
|---|---|
| Patients | 33 (32 unique + 1 duplicate from test import) |
| Encounters | 2,344 |
| Problems | 1,376 |
| Medications | 228 |
| Allergies / Immunizations / Labs | per patient |
| Staff users | 11 |
| Appointments | 179 |
| Internal messages | 97 |

### 4.2 Ghost user rows from CCDA imports
Synthea CCDAs reference synthetic providers; OpenEMR's CCDA importer creates skeleton rows in `users` for each (e.g., ids 6, 7 with NULL `username`/`fname`/`lname`). Harmless in demo, but worth knowing:
- These rows have `authorized=NULL` and don't appear in any auth-relevant query.
- A real production import path needs a strategy for de-duplicating providers across documents.

### 4.3 Duplicate patient from test re-import
Chester802 Aufderhar910 was imported twice (test import + bulk loop). The CCDA importer does not de-duplicate by external id. **Finding:** the importer assumes you've handled de-duplication upstream.

---

## 5. Compliance & Regulatory Audit

### 5.1 BAA assumption (per case study)
The case study explicitly directs us to *"act as if you have a signed Business Associate Agreement with all LLM providers that no data will be used for training purposes."* This grants us permission to send PHI to Anthropic's API for the agent's reasoning step.

### 5.2 Audit logging — table inventory + open verification
OpenEMR ships with multiple log/audit tables:

| Table | Purpose (preliminary) |
|---|---|
| `audit_master` / `audit_details` | **CCDA document approval workflow** — NOT a general PHI access log |
| `log` | General access log (verify scope) |
| `extended_log` | Extended diagnostic log (verify scope) |
| `api_log` | API call log (verify whether FHIR is included) |
| `clinical_rules_log` | Clinical decision support evaluation |
| `direct_message_log` | Direct messaging events |
| `notification_log` | Notification dispatch events |
| `payment_processing_audit` | Billing operations |

**Critical open question:** *Does every FHIR API request land in `log` or `api_log` with `user_id + resource_type + method + timestamp + outcome`?* This is the single most load-bearing claim in the compliance pillar. Earlier draft assumed yes. **Must be verified by reading `library/log.inc.php` and tracing a sample FHIR call through to a database row.**
- If verified true: the agent inherits HIPAA-compliant audit logging by going through FHIR. Architecture story stands.
- If verified false: we need to add audit logging at the agent layer for every cache hit *and* every live FHIR call. Architecturally non-trivial.

### 5.3 Cache and PHI
The Redis context cache (§Performance) holds PHI. It is therefore subject to the same handling rules as the database:
- Live in the same trust boundary (same VPC / same compose stack).
- Never expose externally (no public Redis ports).
- TTL must be short enough that stale records aren't relied on for clinical decisions.
- Cache reads should themselves be auditable (consider: log cache hits at the agent layer, not Redis-side).

### 5.4 Data retention / breach notification
*TBD — out of scope for MVP audit beyond noting the requirement exists and mapping to OpenEMR's existing posture.*

### 5.5 Patient Tracker as registration / flow signal
OpenEMR ships `interface/patient_tracker/` with `patient_tracker` and `patient_tracker_element` tables — analog of Epic ED Tracker / Cerner LaunchPoint. Status transitions and `pc_apptstatus = '@'` (Arrived) on `openemr_postcalendar_events` are observable signals our agent can poll for the multi-trigger fan-in (`ARCHITECTURE.md` §4.8). No new infrastructure required.

---

## Outstanding Items
- [ ] **(Highest priority)** Verify what `log`/`api_log` actually captures for FHIR API calls. The compliance story depends on it. Trace one FHIR request from URL → controller → DB log row.
- [ ] Read OAuth2 flow end-to-end (`oauth2/` controllers, scope enforcement, token issuance/expiry/refresh). Build a sequence diagram for `ARCHITECTURE.md`.
- [ ] `curl -I https://localhost:9300/` to confirm presence/absence of security headers (CSP, HSTS, X-Frame-Options).
- [ ] Measure actual cold FHIR latency against a complex Synthea patient with `time curl ...` — replace estimated numbers in §2.1 with measured.
- [ ] Trace one PHI-access path manually (URL → controller → query → audit log call). Confirm log fires *before* PHI return.
- [ ] Confirm whether OpenEMR's MFA is U2F (uses abandoned `yubico/u2flib-server`) or has migrated to TOTP/WebAuthn.
- [ ] External validation of OpenEMR's adopter count (off-repo claim).
- [ ] Data-quality probing on Synthea: optional fields coverage, units, referential integrity, date sanity.
- [ ] Compliance §5.4 — data retention / breach notification posture.
- [ ] Module / extension system in `modules/` — what's there, what auth model.
- [ ] Multi-site (`sites/`) — how isolation actually works (one DB per site? shared DB with site column?).
