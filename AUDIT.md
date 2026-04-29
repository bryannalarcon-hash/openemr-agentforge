# OpenEMR Audit — AgentForge Clinical Co-Pilot

> **Status:** Hard-gate ready. Living document; updated as findings change.
> **Owner:** bryannalarcon@gmail.com
> **Date started:** 2026-04-27 · **Last hardened:** 2026-04-28

---

## Summary

*(~500 words. Detail in the six pillars below.)*

OpenEMR is the right foundation for a Clinical Co-Pilot. The audit closed the load-bearing claim — that FHIR API requests generate durable, user-attributable audit rows — by tracing the code path end to end and reproducing it live. A `GET /apis/default/fhir/Patient` with an OAuth bearer token produces, in the same transaction, rows in `log` (event=`api`, user attribution), `log_comment_encrypt` (checksums for tamper evidence), and `api_log` (`user_id`, `method`, `request`, full URL, request_body + response). Path: `ApiResponseLoggerListener` → `EventAuditLogger::recordLogItem` → `LogTablesSink::record`. Reproducible (§5.2).

The most consequential security finding is a **PHI risk in default audit settings**: `api_log_option` ships at `2` ("Full Logging") which writes the complete FHIR response body into `api_log.request_body` and `api_log.response`; with `enable_auditlog_encryption=0` (the default), payloads are stored plain in MariaDB, and `audit_events_query` captures patient UUIDs in WHERE clauses. **For MVP deployment, `api_log_option=1` (metadata-only) and audit-log encryption must be enabled**, or PHI duplicates into the audit store (§5.3).

Authorization is enforceable and inheritable. OAuth2 + SMART scopes work as advertised: a token narrowed to `user/Patient.read` returns HTTP 401 on `/fhir/Observation`; missing/garbage tokens return 401; identity captured as `user_id` in `api_log`. The agent should sit downstream of the `AuthorizationListener` PEP, not reimplement (§3.4).

Performance is workable but uneven and **bounded by structural OpenEMR characteristics no agent-side optimization can change**. Local warm FHIR latency per resource is 200–500 ms; cloud is a consistent 2–3× penalty. **First-call Observation hit 10.58 s on local** (cold MariaDB query cache); cloud's pre-warmed MariaDB plugin avoided this. Naive sequential 6-resource context assembly: ~2.0 s local, **~5.0 s cloud** (§2.3, §2.5). The Redis pre-warming strategy in `ARCHITECTURE.md` is justified by these numbers, not just suspected.

**Scalability ceilings imposed by the OpenEMR stack** (§2.7): PHP-FPM bootstrap floors every FHIR call at ~10–30 ms regardless of optimization; MariaDB schema is legacy-shaped (single FHIR Patient = joins across 5+ tables); no native event bus (we poll `form_encounter` watermark); audit log is a synchronous write hotspot at scale; OAuth token TTL hardcoded at 3,600 s; cross-site patient identity impossible without an external MPI. These don't break the agent — they *limit our optimization ceiling*. Any "scale by reducing latency below the PHP floor" move would require bypassing OpenEMR (which we explicitly chose not to do for ACL+audit reasons). **The cache becomes load-bearing at every scale tier exactly because of this floor.**

Web/app posture is strong on transport (HSTS preload, X-Frame-Options DENY on login, HttpOnly+SameSite=Strict cookies) but has gaps: cookies not flagged `Secure` even on HTTPS, CSP limited to `frame-ancestors 'none'`, login throttles generous (100 IP fails/hr). MFA is TOTP-or-U2F; U2F depends on the abandoned `yubico/u2flib-server`; no WebAuthn path. The AngularJS 1.x frontend is end-of-life since Jan 2022 — structural debt that constrains UI integration to the iframe-via-custom-module pattern.

Data quality matches the case-study assumption that Synthea is good but imperfect. Of 33 patients: all have DOB/sex/address but **all 33 lack phone numbers**; of 228 prescriptions, every row has a drug name + RxNorm code but **none** have structured `unit` or `quantity` — dose lives in free-text. Labs, problems, and encounters are structurally complete. One confirmed duplicate patient. Two ghost provider rows in `users` (NULL password, cannot authenticate). Agent must be defensive about doses (parse free-text), phone numbers (assume missing), and duplicate patients (warn rather than merge).

Verdict: **green-light**. Audit-blocking issues are bounded, tractable, and resolved at deploy-config time. Scalability ceilings are real but well-understood and addressed by the architecture's caching strategy.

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
- **Implications for the agent:** The agent will run alongside a production-mode OpenEMR. Any Stage-2 deployment doc must explicitly set `OPENEMR_ADMIN_PASS`, `MYSQL_PASS`, etc. via the host env. Secrets sourced from a secret manager (Doppler, Vault, AWS SSM, Railway env), never from the compose file.

### 1.2 `setup.php` remains accessible post-install
- **File:** `setup.php` lines 49–57 (in-source comment warns of this).
- **Risk:** Re-running setup against a populated database is a takeover vector.
- **Action:** Delete or 403-gate after first install (Apache `<Files setup.php>` deny rule, or `RewriteRule ^setup\.php$ - [F,L]`).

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
- **Confirmed live:** `yubico/u2flib-server` 1.0.2 is still in `composer.lock` and used by `interface/usergroup/mfa_u2f.php` and `src/Common/Auth/MfaUtils.php` (`new \u2flib_server\U2F(...)`). MFA selection in `MfaUtils` is a switch over `'TOTP' | 'U2F'` rows in `login_mfa_registrations`. There is no WebAuthn implementation anywhere in `src/`, `library/`, or `interface/`.
- **Risk:** Medium for the U2F lib (security-critical, unmaintained); lower for the rest.
- **Action:** Document U2F-via-abandoned-lib as a known risk; for the agent's MVP deployment, configure tenants to TOTP only (administrators choose per user via `interface/usergroup/mfa_registrations.php`).

### 1.6 Supply-chain — npm vulnerabilities (1 high, 5 moderate)
`npm audit --omit=dev` against the root `package.json`:
| Package | Severity | Issue |
|---|---|---|
| `angular@1.x` | **High** | RegEx DoS via `$resource`; RegEx DoS via `<input type="url">` |
| `angular-sanitize` | Moderate | Incomplete special-element filtering (XSS-adjacent) |
| `jszip` (via `dwv`) | Moderate | Prototype pollution; path traversal in `loadAsync` |
| `validate.js` | Moderate | RegEx DoS, **no fix available** |

- **Structural finding:** OpenEMR's main frontend framework is **AngularJS 1.x — end-of-life since Jan 2022**. The Angular CVEs cannot be patched without a frontend rewrite. This is a long-lived supply-chain debt item, not a one-shot fix.
- **Implication for the agent:** any agent UI surface should not re-use the legacy AngularJS shell. New UI lives in a Twig page (server-rendered) that uses small, modern islands of vanilla JS / fetch — keeping the agent off the EoL surface.

### 1.7 Rate limiting — mostly absent at the app layer (verified)
- **Finding (corrected):** OpenEMR *does* ship per-account and per-IP login throttling in `src/Common/Auth/AuthUtils.php:1100–1270`. Configuration:
  - `password_max_failed_logins = 20` (lock account after 20 fails)
  - `ip_max_failed_logins = 100` (lock IP after 100 fails)
  - `time_reset_password_max_failed_logins = 3600` (1-hour reset window)
  - `timeout = 7200` (session 2 hours)
- **What's still missing:** No FHIR API rate limit. No OAuth `/oauth2/default/token` throttling. No global request-rate cap. The thresholds for login lockout are very generous (100 IP fails/hr is enough for slow credential stuffing).
- **Demo-farm note still applies:** `OpenEMR\Common\Session\SessionTracker::processSessionThrottleDown` (`src/Common/Session/SessionTracker.php:81`) is described in code as *"to prevent abuse of the demo farm"* — a public-demo gate, not a production safeguard.
- **Action:** Reverse proxy (Caddy/Traefik with rate-limit plugin, or Cloudflare) in front of any deployed instance, with explicit caps on `/oauth2/*` and `/apis/default/fhir/*`. Tighten `ip_max_failed_logins` to 10–20 for production.

### 1.8 Security headers — measured (mixed posture)
Verified live with `curl -kI`:

| Header | Root `/` (302) | Login page `/interface/login/login.php` |
|---|---|---|
| `Strict-Transport-Security` | ✅ `max-age=31536000; includeSubDomains; preload` | ✅ same |
| `X-XSS-Protection` | ✅ `1; mode=block` (legacy) | ✅ same |
| `X-Frame-Options` | ❌ absent on root | ✅ `DENY` |
| `Content-Security-Policy` | ❌ absent on root | ⚠️ partial: `frame-ancestors 'none'` only |
| `X-Content-Type-Options` | ❌ absent | ❌ absent |
| `Referrer-Policy` | ❌ absent | ❌ absent |
| `Permissions-Policy` | ❌ absent | ❌ absent |

- **Cookies (`/interface/login/login.php` Set-Cookie):**
  - `OpenEMR=<sid>; Max-Age=28000; path=/; SameSite=Strict; HttpOnly` — but **no `Secure` flag** even on HTTPS.
  - `App=OpenEMR; Max-Age=31536000; path=/; HttpOnly; SameSite=Strict` — long-lived (1 year) tracking-style cookie, also no `Secure`.
- **Risk:** Without `Secure`, a clear-text intermediary (proxy misconfig, mixed-content downgrade) can leak the session cookie. Without a real CSP, AngularJS pages have no in-depth XSS defence.
- **Action:** Set `Secure` on the session cookie (Apache `Header always edit Set-Cookie ^(.*)$ "$1; Secure"` or in PHP via `session_set_cookie_params`); add `default-src 'self'`, `script-src 'self' 'unsafe-inline'` (still required by AngularJS) CSP, `Referrer-Policy: same-origin`, `X-Content-Type-Options: nosniff` at the proxy layer.

### 1.9 Strong CI gates (positive finding)
`.github/workflows/` includes: `composer.yml`, `composer-require-checker.yml`, `hadolint.yml`, `docker-compose-lint.yml`, `database.yml`, `inferno-test.yml` (FHIR conformance), `conventional-commits.yml`, `api-docs.yml`. Pre-commit hooks per CLAUDE.md run phpstan/rector/phpcs/codespell.
- **Implication:** OpenEMR's contribution gates are non-trivial. New code is held to higher standards than legacy.

### 1.10 Image entrypoint assumes Docker named-volume semantics (deployment-blocking finding)
- **Trigger:** Deploying `openemr/openemr:latest` to a platform that uses bind-mount volumes (e.g. Railway) with `sites/` mounted as a persistent volume causes crashloop: `PHP Fatal error: Uncaught Error: Failed opening required '.../sites/default/sqlconf.php'` followed by "Plan to try an upgrade from 0 to 9". The container exits and restarts indefinitely.
- **Root cause:** The image ships pre-baked template files in `sites/default/` (starter `sqlconf.php`, default config, scaffolding). On first boot the entrypoint reads them. With Docker's native named volumes, an empty volume auto-populates from the image's existing content on first mount. With bind-mount volumes (Railway, k8s `hostPath`, etc.), the empty volume **overlays** the mount path and hides the baked template. The entrypoint then fails because it can't find the scaffolding it expects.
- **Same root cause** as the local empty-`vendor/` crash we hit on day-one with `docker/development-easy/`'s named volumes (which were uninitialised by the image entrypoint).
- **Mitigation in this fork:** `Dockerfile` stashes a copy of `sites/` at `/usr/local/share/openemr-sites-template`; `docker/init-sites.sh` is a wrapper entrypoint that copies the template into the live `sites/` path on first boot if empty, then exec's the original `openemr.sh`. Idempotent on subsequent boots.
- **Upstream improvement:** worth proposing — either auto-seed bind-mounted volumes at first boot in `openemr.sh` directly, or document the bind-mount caveat prominently in the docker README.

### 1.11 OAuth client secrets stored unencrypted
- **Finding:** `oauth_clients.client_secret` is stored as a raw string in MariaDB (verified by inspecting the registration response and querying the row). There is no app-level encryption.
- **Risk:** Anyone with read access to the OpenEMR DB can replay registered clients. Reinforces the §1.1 / §5.5 secret-handling story (DB credentials must themselves be tightly scoped).

**Implications for the agent (Security pillar):** the agent's OAuth client must be a confidential client (registered with `application_type: private`); the agent host must source its `client_secret` from a secret manager and never persist it in environment files or images; the deployment must terminate TLS at the proxy and add the missing security headers; admins should disable U2F MFA in favour of TOTP.

---

## 2. Performance Audit

### 2.1 Latency budget vs. clinical workflow
The case study's 90-seconds-between-rooms physician scenario sets the latency budget. Useful breakdown:

| Path | Typical | Acceptable for 90s visit window |
|---|---|---|
| Intranet, single-DC, FHIR GET | 50–200 ms | Yes |
| Cloud, public internet, no cache, multi-resource fetch | 2–3 s warm; 10s+ cold | Borderline |
| Cloud, warm Redis cache + LLM | ~1 ms cache + 1–3 s model | Yes |

### 2.2 Measured FHIR latency (5 samples per resource, single Synthea patient)
Local instance (`https://localhost:9300`), authenticated with admin token, patient `a1a5edf1-a1ac-4dfd-842e-c857a182e436`. **Reproduce** with:

```bash
TOK=$(cat /tmp/access_token.txt)  # or re-issue via /oauth2/default/token
PID="a1a5edf1-a1ac-4dfd-842e-c857a182e436"
for resource in "Patient/$PID" \
    "Condition?patient=$PID&_count=20" \
    "MedicationRequest?patient=$PID&_count=20" \
    "Observation?patient=$PID&_count=20" \
    "Encounter?patient=$PID&_count=20" \
    "AllergyIntolerance?patient=$PID&_count=20"; do
  for i in 1 2 3 4 5; do
    curl -k -sS -H "Authorization: Bearer $TOK" -o /dev/null \
      -w "$resource sample $i: %{time_total}s\n" \
      "https://localhost:9300/apis/default/fhir/$resource"
  done
done
```

| Resource | Sample 1 (cold) | Samples 2–5 (warm) | Bytes returned |
|---|---|---|---|
| `Patient/{id}` | 236 ms | 217–230 ms | 2,226 |
| `Condition?patient=…&_count=20` | 319 ms | 247–251 ms | 33,451 |
| `MedicationRequest?patient=…&_count=20` | 664 ms | 511–516 ms | 10,433 |
| `Observation?patient=…&_count=20` | **10,581 ms** | 556–575 ms | 25,101 |
| `Encounter?patient=…&_count=20` | 247 ms | 246–302 ms | 17,131 |
| `AllergyIntolerance?patient=…&_count=20` | 198 ms | 191–202 ms | 9,556 |

- **Headline:** the **first Observation call took 10.58 s** — almost certainly cold MariaDB query cache + a wide table scan over Synthea's heavy lab-result rows (12,496 `procedure_result` rows in the local DB). After that it settled to ~570 ms warm. Without pre-warming, that single resource type can blow the case-study budget on its own.
- All other resources are 200–700 ms warm, which is fine for the agent's read pattern.

### 2.3 Naive context assembly time (sequential 6 resources)
Single patient, all 6 resources fetched back-to-back (no parallelism, no cache):

| Run | Patient | Total |
|---|---|---|
| 1 (warm) | `a1a5edf1-…436` | **2.032 s** |
| 2 (warm) | `a1a5edf1-…436` | 2.055 s |
| 3 (warm) | `a1a5edf1-…436` | 1.964 s |
| 4 (cold) | `a1a5ee2c-…1e1` (different patient) | 2.488 s |

This is the floor (warm DB caches, single sequential client, localhost network). On a public-internet path with TLS and a non-warm DB, the same naive sequence would more plausibly land in the 5–10 s range — and that's *before* the LLM is invoked.

### 2.4 Measured FHIR latency — cloud (Railway, public internet, same patient)

Same battery as §2.2, but against the deployed Railway instance (`https://openemr-agentforge-production.up.railway.app`), authenticated with a token issued by the same `password` grant. Same patient UUID, same `_count`. From a residential WSL2 host over the public internet → Railway us-west1 → Railway-managed MariaDB.

| Resource | Local cold | Local warm | **Cloud cold** | **Cloud warm** | Cloud / Local warm |
|---|---|---|---|---|---|
| `Patient/{id}` | 236 ms | 217–230 ms | 1,280 ms | 530–555 ms | **2.4×** |
| `Condition?_count=20` | 319 ms | 247–251 ms | 714 ms | 628–733 ms | **2.7×** |
| `MedicationRequest?_count=20` | 664 ms | 511–516 ms | 1,407 ms | 1,440–1,641 ms | **2.9×** |
| `Observation?_count=20` | **10,581 ms** | 556–575 ms | 1,236 ms | 929–1,022 ms | **1.7×** |
| `Encounter?_count=20` | 247 ms | 246–302 ms | 530 ms | 544–611 ms | **2.0×** |
| `AllergyIntolerance?_count=20` | 198 ms | 191–202 ms | 609 ms | 524–574 ms | **2.7×** |

Three observations:

1. **Cloud penalty is ~2–3× warm-vs-warm**, dominated by network round-trip + TLS + Railway proxy hop. This validates the §2.1 budget table's "2–3 s" cloud range when summed across resources.
2. **The 10.58 s cold Observation outlier did not reproduce on cloud (1.24 s).** Railway's MariaDB plugin appears to come up pre-warmed — the recent dump-import (12,496 procedure_result rows freshly INSERTed) means InnoDB's buffer pool already holds the relevant pages. Local's worst-case cold scenario is the actual worst case; cloud's first call is closer to local's warm. Worth noting in the agent's failure-mode planning: cold worst-case is a *local restart* hazard, not a cloud-deploy hazard.
3. **`Observation` response on cloud is 46,832 B vs local 25,101 B** for the same patient + `_count=20`. Either the cloud DB has additional Observation rows from the import (CCDA re-imports created some duplicates) or the cloud server is including inline `included` resources that local isn't. Worth a one-line follow-up; doesn't change the latency conclusion.

### 2.5 Naive sequential context assembly — cloud

Same 6-resource sequential pull as §2.3, but against the public Railway instance:

| Run | Patient | Total | Multiplier vs local warm (~2.0 s) |
|---|---|---|---|
| Cloud warm 1 | `…e436` | **5.32 s** | 2.6× |
| Cloud warm 2 | `…e436` | 4.99 s | 2.5× |
| Cloud warm 3 | `…e436` | 4.89 s | 2.4× |
| Cloud cold (different patient) | `…01e1` | 3.37 s | 1.7× (Railway pre-warmed; smaller Observation result for this patient) |

**~5 seconds for a sequential warm context assembly on Railway**, against the case study's 90-second visit budget — consumes 5–6% of the budget on EHR retrieval alone. Without pre-warming, two patients in a row would put the *foreground-visible* EHR latency past 10 seconds before the LLM is invoked. The Redis pre-warm strategy in `ARCHITECTURE.md` §4.2 is not optional for the cloud-deployed agent — it is the load-bearing decision that brings cloud back into the local warm range. Even with parallelism (running the 6 fetches concurrently), the long pole is `MedicationRequest` at ~1.5 s; pre-warming makes that a Redis read instead.

### 2.6 Bottleneck and mitigation
The dominant performance constraint is OpenEMR's MariaDB on first reads (especially for Observation/lab-heavy resources) plus the PHP-FPM bootstrap floor on every FHIR call. The agent's workload is hot-repeated reads of the same patient, which is exactly the shape Redis is good at.

- **Pre-warming strategy** (see `ARCHITECTURE.md` §4 for full detail):
  - **Two cache layers**: `bundle:{site}:{patientId}` for FHIR data (populated by system-token worker, 5–10 min TTL); `summary:{site}:{userId}:{patientId}:{appointmentId}` for the LLM-rendered briefing (populated at T-30min).
  - **Per-patient keying** with **read-time ACL gate** before any cache hit is served — preserves PHI safety without paying the 10× memory cost of per-user keying at hospital scale.
  - **Rolling pre-warm worker** (30-second ticks, BATCH=5 in flight) instead of a shift-start surge; net new pre-warms per minute scale linearly with the appointment-arrival rate, not with the size of the day's schedule.
- **Concrete guarantee** the cache must give: a Layer 2 hit returns the briefing in ~30–50 ms total (ACL gate + Redis GET); a Layer 1 hit + inline LLM render is ~2.2 s; a full cold pipeline (no cache) is ~5.7 s sequential. Bench in `ARCHITECTURE.md` §4.13a.

**Implications for the agent (Performance pillar):** never call FHIR Observation cold in the user's foreground path — always pre-warm. If pre-warming hasn't happened, render a partial context immediately (Patient + Condition + MedicationRequest, ~1 s) and stream Observation lazily.

### 2.7 Scalability ceilings imposed by the OpenEMR stack

Performance findings above measure *what we get today*. This subsection captures *what no amount of agent-side optimization can change*, because the constraint is structural to OpenEMR's stack. Knowing these ceilings shapes which scaling moves are viable (additive — read replicas, sharded Redis, multi-region) versus which would require forking OpenEMR (not viable for MVP, possibly never).

| Constraint | Where it bites | Why we can't optimize past it |
|---|---|---|
| **PHP-FPM bootstrap floor** (~10–30 ms per request) | Every FHIR API call, every ACL-gate call | Adding caching at the agent layer skips it; it can't be removed from the FHIR-API path itself without bypassing OpenEMR (which we explicitly chose not to do for ACL+audit reasons) |
| **MariaDB schema is legacy-shaped** — single FHIR Patient resource = joins across `patient_data` + ~5 contact/address tables | Cold-cache reads of compound FHIR resources | Schema redesign would mean forking OpenEMR; the relational shape is hardcoded into ADODB compatibility layer + ~25 years of code |
| **No native event bus / no FHIR Subscriptions** | Walk-in detection (we poll `form_encounter` watermark every 30s) | Adding pub/sub requires modifying OpenEMR. Polling is the practical answer until upstream adds it. |
| **Synchronous audit-log writes** to `log` + `log_comment_encrypt` + `api_log` per request | Becomes a write hotspot at hospital scale (300+ concurrent users); no batching, no sharding | Tunable only by changing OpenEMR's logger code or accepting log-table growth |
| **OAuth access-token TTL hardcoded at 3,600 s** | Refresh-token flow runs more often at scale | Changing requires OpenEMR config or code change; not a per-deployment setting |
| **Single-DB-per-site multi-site model** | Cross-site patient identity impossible without external MPI | Forking OpenEMR's site-routing model is high-risk; the cleaner answer is to add a separate MPI service (Carequality / CommonWell integration) — a separate engineering project |
| **AngularJS 1.x frontend (EoL since Jan 2022)** with unfixable RegEx-DoS CVEs (`AUDIT.md` §1.6) | Constrains UI integration choices (iframe is the safest containment); blocks long-term migration to a modern frontend without a forklift rewrite | Not under our control; OpenEMR project has no published migration plan |
| **Bulk FHIR Export performance unknown at scale** (§3.3 capability claim, no public benchmarks) | Population-health features (out of MVP scope) would hit this first | Can't predict ceiling without measurement; likely needs upstream optimization for >10K-patient cohorts |

**The architectural options OpenEMR's choices RULE OUT for us:**

- ❌ Sub-50 ms FHIR response times — the PHP bootstrap is the floor.
- ❌ Real-time push notifications from EHR — no event bus / Subscriptions support.
- ❌ Field-level ACL within a patient's chart — OpenEMR's ACL is patient-level only (relevant for the sensitive-encounter edge case the architecture flags).
- ❌ Cross-site patient identity — no Master Patient Index; each site is its own world.
- ❌ Online schema changes without downtime — Doctrine migrations require a maintenance window.

**What this means for scaling at every tier of `ARCHITECTURE.md` §7:** every "scale by adding capacity" move (read replicas, sharded Redis, multi-region, more agent replicas, prompt caching, model-mix per use case) is fine — these don't fight OpenEMR. But **any "scale by reducing per-FHIR-call latency below the PHP floor" move would require bypassing OpenEMR**, which we explicitly chose not to do for ACL + audit reasons. The Redis cache becomes the load-bearing optimization at every scale tier, exactly because of this floor. Without it, the architecture is bounded by the slowest part of OpenEMR (PHP bootstrap × number of FHIR calls per query); with it, the bound is the LLM call itself.

**Implications for the agent (scalability pillar):** the cache is structural, not polish. A future-proofed deployment design assumes OpenEMR's PHP/MariaDB/AngularJS stack stays fundamentally the same shape for the foreseeable future — the agent is a *parallel* service, not a refactor of the upstream app. This is also why the `interface/modules/custom_modules/` extension pattern matters: it lets the agent ride alongside OpenEMR's evolution without entangling our fork.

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
- **`/sites/{site}/`** — per-tenant config (sqlconf.php, documents/, LBF). Multi-site is path-isolated (see §5.5).
- **`/interface/modules/{custom_modules,zend_modules}/`** — module surface (see §5.6).

### 3.2 API entry points
- **REST:** `/apis/default/api/...` via `apis/dispatch.php` (centralized router; `.htaccess` rewrites all paths through it).
- **FHIR:** `/apis/default/fhir/...` (same dispatcher; routes in `apis/routes/_rest_routes_fhir_r4_us_core_3_1_0.inc.php`).
- **Auth:** OAuth2 + SMART on FHIR scopes (`patient/`, `user/`, `system/`).
- **Listener stack on every kernel request** (event subscribers, `src/RestControllers/Subscriber/`):
  - `OAuth2AuthorizationListener` — token validation
  - `AuthorizationListener` — scope check (PEP, see §3.4)
  - `CORSListener`
  - `RoutesExtensionListener`
  - `ApiResponseLoggerListener` — runs on `KernelEvents::TERMINATE`, writes the audit row (see §5.2)

### 3.3 FHIR API capabilities (relevant for agent)
- **Read surface:** ~30+ resources from the USCDI v1 set — `Patient`, `Encounter`, `Observation`, `Condition`, `MedicationRequest`, `AllergyIntolerance`, `Immunization`, `DocumentReference`, `Procedure`, `DiagnosticReport`, `CarePlan`, `Goal`, `Provenance`, `ServiceRequest`, etc.
- **Write surface:** `POST/PUT` only for `Patient`, `Organization`, `Practitioner`. **No `POST /fhir/Bundle`, no write support for clinical resources.**
- **Special operations:** `POST /fhir/DocumentReference/$docref` (generates C-CDA), `GET /fhir/Patient/$export` (Bulk FHIR Export v1.0).
- **Implication:** the agent is a *read* workload. Architectural decisions should not assume FHIR write-back is available.

### 3.4 Authorization model — verified end to end
- **Scope shape:** `{scopeType}/{Resource}.{permission}`, where `scopeType ∈ {patient, user, system}`. Built and enforced in `src/RestControllers/Subscriber/AuthorizationListener.php:142–189`:
  ```php
  $scopeType = $event->getScopeType();
  // ...
  $scope = $scopeType . '/' . $event->getResource() . '.' . $event->getPermission();
  // check access token scopes
  ```
- **Token issuance:** `/oauth2/default/token` (custom password grant in `src/Common/Auth/OpenIDConnect/Grant/CustomPasswordGrant.php`); `expires_in` defaults to 3600 (1 hr) and a refresh token is issued. SMART standalone and EHR-launch flows live alongside in `AuthorizationController.php`.
- **`user_role` parameter** (passed at token issuance) determines whether the client targets the staff API (`users`) or the patient portal (`patient`). MFA is required when `user_role=api` and the user has MFA registrations.
- **Negative test (reproducible):** with a token narrowed to `openid api:fhir user/Patient.read`, calling `/fhir/Observation` returns `HTTP 401 {"error":"An error occurred","message":"Unauthorized"}`. Missing or garbage tokens return 401 with the resource-owner-denied message. Identity in the audit row is the `user_id` resolved from the token (verified `user_id=1` for admin in §5.2).

### 3.5 OpenEMR's role-based access control (ACL)
Standard ACL groups shipped: **Physicians** (doc), **Clinicians** (clin), **Front Office** (front), **Accounting** (back), **Administrators** (admin), **Emergency Login** (breakglass). The agent should inherit the user's ACL via OAuth scopes — not reimplement. Module-side ACL is enforced via `AclMain::aclCheckCore('section', 'permission')` (see §5.6).

**Implications for the agent (Architecture pillar):** the agent runs as an OAuth client behind the existing PEP. It must request the *minimum* scope set the workflow needs (cf. principle of least privilege) and surface the issued scopes to its tool layer so it doesn't even attempt out-of-scope reads.

---

## 4. Data Quality Audit

### 4.1 Demo data state (post-Synthea import + seeder, measured 2026-04-28)

| Layer | Count |
|---|---|
| Patients | 33 (32 unique + 1 confirmed duplicate) |
| Encounters | 2,344 |
| Problems (`lists.type='medical_problem'`) | 1,376 |
| Prescriptions | 228 |
| Procedure results (labs) | 12,496 |
| Staff users (incl. ghosts) | 11 |
| Appointments | 179 |
| Internal messages | 97 |

### 4.2 Patient demographics — completeness
| Field | Missing |
|---|---|
| DOB | 0 / 33 |
| sex | 0 / 33 |
| race | 1 / 33 |
| ethnicity | 0 / 33 |
| street | 0 / 33 |
| **phone_home** | **33 / 33** |

The phone field is structurally present but always blank — Synthea doesn't populate it in our import. The agent must not attempt SMS/voice outreach off `patient_data.phone_home`.

### 4.3 Prescriptions — structured doses are missing
Of 228 prescription rows:

| Field | Missing |
|---|---|
| `drug` (drug name) | 0 |
| `rxnorm_drugcode` | 0 |
| `unit` (dose-unit FK to list_options) | **228** |
| `quantity` | **228** |

`drug_dosage_instructions` is the only place dosage shows up — and it is free text ("Take 1 tablet by mouth daily", etc.). Any structured reasoning over doses (max-dose checks, renal adjustments) requires parsing that string. Documented as an explicit failure mode for the agent.

### 4.4 Lab results, problems, encounters — structurally complete
- 12,496 `procedure_result` rows: 0 missing `units`, 0 missing `result_code` (LOINC), 0 missing `result` value.
- 1,376 problems: 0 missing onset `date`, 0 missing `diagnosis` code (SNOMED CT-style).
- 2,344 encounters: 0 missing `date`.

### 4.5 Duplicate patient (confirmed)
```
SELECT fname, lname, DOB, COUNT(*) FROM patient_data
GROUP BY fname, lname, DOB HAVING COUNT(*) > 1;
-- Chester802 Aufderhar910 1966-06-17 → 2 rows
```
The CCDA importer does not de-duplicate by external id. **Agent behaviour:** when patient lookup returns >1 hit on `name + DOB`, surface both as "possible duplicate" rather than auto-merging.

### 4.6 Ghost user rows from CCDA imports — verified harmless
Synthea CCDAs reference synthetic providers; OpenEMR's CCDA importer creates skeleton rows in `users`:

| id | username | fname | lname | authorized | active | password |
|---|---|---|---|---|---|---|
| 6 | NULL | NULL | NULL | NULL | 1 | **NULL** |
| 7 | (empty) | NULL | NULL | NULL | 1 | **NULL** |

`active=1` is misleading but `password=NULL` and `username=NULL` mean the password-hash compare in `AuthUtils` cannot succeed — these rows cannot authenticate. Other system users (id 2–4: phimail-service, portal-user, oe-system) have `password='NoLogin'` (literal string, not a hash) and `active=0` — explicit no-login posture. **No referential-integrity authentication risk.**

### 4.7 Patient identifier scheme
FHIR resources are addressed by UUID (`patient_data.uuid`), not the legacy `pid`. Provenance rows the agent reads will surface UUIDs everywhere — never confuse them with the integer `pid` used in the legacy schema.

**Implications for the agent (Data Quality pillar):** parse free-text dose strings, treat phone fields as missing by default, defensive duplicate-lookup behaviour, address patients by UUID, and never accept the agent's own provider lookups for ACL — go through OpenEMR's `users` table (and ignore ghost rows lacking a password hash).

---

## 5. Compliance & Regulatory Audit

### 5.1 BAA assumption (per case study)
The case study explicitly directs us to *"act as if you have a signed Business Associate Agreement with all LLM providers that no data will be used for training purposes."* This grants us permission to send PHI to Anthropic's API for the agent's reasoning step.

### 5.2 Audit logging — verified end to end (was: open question)
**Evidence path:** `ApiResponseLoggerListener::onRequestTerminated` (`src/RestControllers/Subscriber/ApiResponseLoggerListener.php:39–104`) → `EventAuditLogger::recordLogItem` (`src/Common/Logging/EventAuditLogger.php:627`) → `LogTablesSink::record` (`src/Common/Logging/Audit/LogTablesSink.php:38–100`). Optional ATNA RFC-3881 sink in `src/Common/Logging/Audit/AtnaSink.php` for organizations that want TLS-syslog forwarding (off by default; toggled by `enable_atna_audit`).

**Reproduction (live, 2026-04-28):**
1. Register an OAuth client at `POST /oauth2/default/registration` and enable it (`UPDATE oauth_clients SET is_enabled=1`).
2. Issue a token via password grant: `POST /oauth2/default/token` with `grant_type=password`, `user_role=users`, scope `openid api:fhir user/Patient.read ...` → returns `expires_in=3600`.
3. Call `GET /apis/default/fhir/Patient?_count=2` → 200, 4,914 bytes.
4. Inspect logs:

```sql
-- log row (parent)
SELECT id, date, event, category, user, log_from FROM log ORDER BY id DESC LIMIT 1;
-- 109798 | 2026-04-28 13:31:45 | api | api | admin | open-emr

-- api_log row (child)
SELECT log_id, user_id, patient_id, ip_address, method, request, request_url,
       LENGTH(request_body), LENGTH(response)
FROM api_log ORDER BY id DESC LIMIT 1;
-- log_id=109798 | user_id=1 | method=GET | request='Patient' |
-- request_url='/apis/dispatch.php/default/fhir/Patient?_count=2' |
-- LENGTH(request_body)=4914 | LENGTH(response)=4914

-- log_comment_encrypt (tamper-evidence)
SELECT log_id, encrypt, version FROM log_comment_encrypt ORDER BY id DESC LIMIT 1;
-- 109798 | No | 4   ← `encrypt='No'` because enable_auditlog_encryption=0
```

In the same transaction the SQL-level `audit_events_query` hooks also wrote three `patient-record-select` rows (`log.id` 109795–109797) capturing the underlying SELECT statements, base64-encoded, with patient UUIDs visible in the WHERE clause when decoded.

**Tables and columns** (canonical):
| Table | Key columns the agent's compliance story rests on |
|---|---|
| `log` | `id, date, event, category, user, groupname, comments, patient_id, success, log_from, menu_item_id, ccda_doc_id` |
| `api_log` | `log_id (FK→log.id), user_id, patient_id, ip_address, method, request, request_url, request_body, response, created_time` |
| `log_comment_encrypt` | `log_id, encrypt ∈ {'Yes','No'}, checksum, checksum_api, version` |

**Configuration flags (verified live values in dev DB):**
| Global | Default | Live value | Effect |
|---|---|---|---|
| `enable_auditlog` | 1 | 1 | Master switch for audit logging |
| `audit_events_http-request` | 1 | 1 | Logs `http-request-{select|update|...}` per request |
| `audit_events_patient-record` | 1 | 1 | Logs SQL queries against patient tables |
| `audit_events_query` | 1 | 1 | Logs SQL of SELECT queries (used above) |
| `enable_auditlog_encryption` | 0 | 0 | If 1, payloads encrypted at rest |
| `api_log_option` | 2 | 2 | 0=off · 1=metadata only · 2=full body |
| `gbl_force_log_breakglass` | 1 | 1 | Force-log Emergency-Login activity |
| `enable_atna_audit` | 0 | 0 | RFC-3881 TLS-syslog forwarder |

**Outcome:** the load-bearing claim from the working notes — that FHIR API requests generate durable audit rows attributable to a user — is verified true.

### 5.3 PHI risk in default audit settings
- **Finding:** with `api_log_option=2` (the default), `api_log.request_body` and `api_log.response` both contain the **full FHIR JSON response** (4,914 bytes for our 2-patient query — that is two complete `Patient` resources including names, DOBs, addresses). A successful `Patient/{id}` call would put a single full PHI record into both columns. In addition, `audit_events_query=1` writes the SQL of patient-table SELECTs into `log.comments` (base64-encoded); decoded, that column reveals patient UUIDs in WHERE clauses.
- **At-rest encryption:** off by default (`enable_auditlog_encryption=0`). Plain text in MariaDB.
- **MVP deployment posture (action):**
  1. Set `api_log_option=1` ("Minimal Logging") to log metadata only (no request/response body).
  2. Set `enable_auditlog_encryption=1` to encrypt payload columns at rest.
  3. Either also set `audit_events_query=0` (to stop writing SQL into `log.comments`) **or** keep it but rely on encryption; the SQL is HIPAA-relevant access trail and arguably should not be silenced.
  4. Restrict DB credentials so only OpenEMR's runtime user can read these tables; admin reports go through `interface/logview/logview.php`, not direct SQL.

### 5.4 Cache and PHI
The Redis context cache (§Performance) holds PHI. It is therefore subject to the same handling rules as the database:
- Live in the same trust boundary (same VPC / same compose stack).
- Never expose externally (no public Redis ports).
- TTL must be short enough that stale records aren't relied on for clinical decisions.
- Cache reads should themselves be auditable. We will record cache hits at the agent layer (one row per agent-served context bundle) so that "who looked at patient X when" is answerable from the agent's own log even when the context was served from Redis.

### 5.5 Multi-site (`sites/`) isolation
- **Layout:** `sites/{site}/sqlconf.php`, `sites/{site}/documents/`, `sites/{site}/LBF/`. Every site has its own `sqlconf.php` with its own `host/login/pass/dbase`. By convention each site runs against a separate MariaDB schema; nothing in the codebase forces it, but cross-site DB sharing is discouraged.
- **Routing:** the `default` segment in `/apis/default/fhir/...` and `/oauth2/default/` selects the site; site-aware code uses `OEGlobalsBag` and the per-site DB connection.
- **Implication for the agent:** keys must include the site name. Cache key `bundle:{site}:{patientId}` for the FHIR-data layer and `summary:{site}:{userId}:{patientId}:{appointmentId}` for the rendered-briefing layer (per `ARCHITECTURE.md` §4.2). Logs already reference the site via `log_from='open-emr'` and the per-site DB; the agent should never aggregate context across sites.

### 5.6 Modules (`interface/modules/`) — extension model
- **Custom modules** live at `interface/modules/custom_modules/oe-module-*` (e.g., comlink-telehealth, claimrev-connect, dashboard-context, ehi-exporter, faxsms, weno).
- **ACL gate:** module installation is gated by `AclMain::aclCheckCore('admin', 'manage_modules')` (see `interface/modules/zend_modules/module/Installer/src/Installer/Controller/InstallerController.php:144,183`). Within modules, request-level ACL uses `AclMain::aclCheckCore('section', 'permission')` (e.g., `('patients', 'demo')` for demographics in the comlink-telehealth controller).
- **Implication for the agent:** if the agent is delivered as an OpenEMR module rather than as an external service, it inherits both the module-install ACL gate and per-request ACL checks — exactly what we want. The module would still authenticate inbound requests via OpenEMR's session for clinician UI calls, and via OAuth for remote calls.

### 5.7 Retention, breach-response queries, and operations
- **Retention:** there is no built-in log-retention scheduler. The `log` table currently holds 109,773 rows on a clean dev install; the table grows unboundedly. Operators must either run a cron-driven `DELETE FROM log WHERE date < DATE_SUB(NOW(), INTERVAL N DAY)` (with corresponding deletes from `log_comment_encrypt` and `api_log`) or rely on backup/archive policy. **MVP posture:** retain 6 years (HIPAA recommendation), document the trim job in `DEPLOYMENT.md`, and exclude `log_comment_encrypt.checksum*` from any rewrite that would invalidate tamper evidence.
- **Breach-response query — "who accessed patient X when?"** (concrete):
  ```sql
  -- API trail (FHIR + REST)
  SELECT l.date, l.user, al.user_id, al.method, al.request, al.request_url
  FROM   log l
  JOIN   api_log al ON al.log_id = l.id
  WHERE  al.patient_id = :pid
  ORDER  BY l.date DESC;

  -- UI trail (page hits + SQL hits via patient-record-select)
  SELECT id, date, user, event, category
  FROM   log
  WHERE  patient_id = :pid AND event LIKE 'patient-record-%'
  ORDER  BY date DESC;
  ```
  An admin can also use `interface/logview/logview.php` (UI) and `interface/reports/audit_log_tamper_report.php` for integrity verification.
- **Tamper evidence:** `log_comment_encrypt.checksum` (sha3-512 over the `log` row) and `checksum_api` (over the `api_log` row) are computed on insert in `LogTablesSink::record`. The tamper report flags rows whose checksums don't match the recomputed values.
- **Secrets management:** the production deployment must source `OPENEMR_ADMIN_PASS`, `MYSQL_PASS`, OAuth client secrets, and LLM API keys from a secret manager (Doppler, Vault, AWS SSM, Railway env). None should land in `git`, the Docker image, the audit log, or the application log. Verified absent from `Dockerfile` and the production compose template; present only in `docker/development-easy/docker-compose.yml` as documented in §1.1.

### 5.8 Patient Tracker as registration / flow signal
OpenEMR ships `interface/patient_tracker/` with `patient_tracker` and `patient_tracker_element` tables — analog of Epic ED Tracker / Cerner LaunchPoint. Status transitions and `pc_apptstatus = '@'` (Arrived) on `openemr_postcalendar_events` are observable signals our agent can poll for the multi-trigger fan-in (`ARCHITECTURE.md` §4.8). No new infrastructure required.

**Implications for the agent (Compliance pillar):** the audit story is genuinely inherited — the agent does not need to build its own audit pipeline for FHIR-mediated reads. It DOES need its own log entries for cache hits (so Redis-served context is not invisible to a HIPAA breach query) and for any reasoning step that happens after the read (so "agent X showed information about patient Y to user Z at time T" is recoverable). MVP must flip `api_log_option` to 1 and enable audit-log encryption before any deploy that touches PHI.
