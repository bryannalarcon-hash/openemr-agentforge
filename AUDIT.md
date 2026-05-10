# OpenEMR Audit — AgentForge Clinical Co-Pilot

> **Status:** Implementation + deploy complete (Railway, 2026-05-03). Living document.
> **Owner:** bryannalarcon@gmail.com
> **Date started:** 2026-04-27 · **Last updated:** 2026-05-03 (post-deploy reconciliation).
> **Last verified against dev:** `cafb6a5fb`. The audit was originally
> anchored on master `281a74a09`; the section deltas below now describe
> `dev` reality, with explicit `(on master)` / `(on dev)` callouts where
> the two diverge. `master` itself promoted to `cafb6a5fb` on 2026-05-10
> (MR !5 + MR !7), so the two branches converge for this trailer.
>
> **Cross-refs:** [`EVAL.md`](./EVAL.md) §6 sabotage rehearsal (Q11
> `207ca1184` — HARD GATE proven blocking via MR !6 in this session);
> [`PATIENT_DASHBOARD_MIGRATION.md`](./PATIENT_DASHBOARD_MIGRATION.md)
> (Q12 surprise-challenge dashboard, OAuth/SPA security covered in §5.10
> below).
>
> Findings here remain accurate
> against this sha; the un-merged `chore/t5-deploy-readiness` branch will
> change the deploy story (compose stack + `/health/live` + `/health/ready`).
> When that branch lands, §4 deploy notes need a refresh.

Status icons used throughout: ✅ fixed · ⚠️ open · ➖ N/A for our deployment · ➡️ deferred.

---

## Summary

This audit was originally written planning-stage (2026-04-27/28). Most findings are now resolved by either the fork hardening or the Railway deploy; some new findings emerged during bring-up. The live deployment is **demo-only** (no real PHI; the case study explicitly directs us to act *as if* a BAA were signed with the LLM provider — §5.1). What follows is a one-page reconciliation; per-finding detail is in §§1–5 and the table at the end.

**Top three risks RESOLVED in our fork or deploy.**
(1) **Default credentials.** All dev-stack defaults (admin/pass, root/root, CouchDB admin/password, SMTP openemr/openemr, the embedded GitHub Composer token in §1.1) never travelled to the deployed image — the Railway openemr service uses an `openssl rand -hex 16` admin password sourced via `${{...}}` plugin references and per-service env vars. Secrets are not committed (verified `.railwayignore` + `git ls-files`). ✅
(2) **OAuth client secrets in env, not config.** The agent's OAuth client_secret + system-flow client_id ship via Railway env vars on the agent service only; they are never baked into the image (commit `da75327bc`). The dev-only Password Grant has been replaced for service-to-service auth by an HMAC-asserted identity JWT bridge (commit `52d2b59cb`) so the agent doesn't proxy a user password through OpenEMR. ✅
(3) **Audit story confirmed inheritable.** The audit-row reproduction in §5.2 was re-run against Railway: a FHIR call still produces matched `log` + `log_comment_encrypt` + `api_log` rows attributable to the resolved `user_id`. The agent does not reimplement audit; it sits downstream of `AuthorizationListener` and `ApiResponseLoggerListener`. ✅

**Top three risks STILL OPEN.**
(1) **Audit log retention is OpenEMR's default — unbounded.** No scheduled trim, no archival job. HIPAA recommendation is 6 years; we documented the trim job (§5.7) but did not implement it. ⚠️
(2) **No automated credential rotation.** `OE_PASS`, `AGENT_HMAC_SECRET`, and the Anthropic key are static Railway env vars. Quarterly rotation is operational policy, not enforced. ⚠️
(3) **Single-replica everything.** ClickHouse, MinIO, Postgres, Redis, MariaDB all run as one replica each. The deploy doc's "When you outgrow this single-replica setup" section (`deploy/RAILWAY.md`, plus `COSTS.md` per-tier projections) is the playbook for the first scaling step. ⚠️

**The deploy-time gotchas theme.** The most striking learning from the deploy was that **most originally-theoretical findings became real bugs during Railway bring-up**. The OpenEMR image entrypoint's bind-mount assumption (§1.10) crashlooped on day one. The seed dump's `keys` table didn't match the openemr image's auto-generated drive crypto keys (new finding §1.12) — every page returned HTTP 500 until we shipped seed-matching keys. The seed's OAuth client `redirect_uri` and `initiate_login_uri` columns held `localhost:8300`/`localhost:9300` (new finding §1.13). Three `OEGlobalsBag` methods existed on our fork's master but not on the deployed openemr image (new finding §1.14), 500'ing tab.php / Bootstrap.php / openemr.bootstrap.php. The seed's `modules.mod_active=0` had to be flipped post-restore (new finding §1.15). The image expected `MYSQL_PASS` but the MySQL plugin emits `MYSQL_PASSWORD` (new finding §1.16). All are documented in `deploy/RAILWAY.md` Known Issues #1–#18 and resolved by either Dockerfile baking, `init-sites.sh` overlays, or post-restore SQL.

**Honest disclosure.** The seed dump's drive crypto keys + the dev-passgrant OAuth client are **demo conveniences, not production-safe**. Shipping seed-matching key material in the image lets anyone with the image decrypt the seed's `oauth_clients.client_secret`. A production deployment would: regenerate drive keys per-tenant on first boot, replace the dev-passgrant flow with proper SMART authorization-code, enable audit-log encryption (`enable_auditlog_encryption=1`), flip `api_log_option=1` (metadata-only), and rotate every secret away from the seed defaults.

**Performance.** Live Railway smoke (2026-05-03): briefing TTFT 357 ms (Layer-2 hit), chat TTFT 1.9 s, chat total 8.9 s for a list query — comfortably inside the 90-second-between-rooms budget (§2.4–2.5). The pre-warm + L2 summary cache strategy from the planning architecture landed and is the load-bearing optimization (§2.6).

**Verdict: green-light for the case-study demo.** Production hardening would require finishing the ⚠️ items above plus the per-tier moves in `COSTS.md`.

---

## 1. Security Audit

### 1.1 Default credentials in dev compose stack — ✅ FIXED IN DEPLOY
- **File:** `docker/development-easy/docker-compose.yml`
- **Original findings:** OpenEMR admin `admin/pass`, MySQL `root/root`, CouchDB `admin/password`, SMTP `openemr/openemr`, Selenium VNC `openemr123`, **GitHub Composer token in env vars (lines 62–64)** — both raw and base64-encoded.
- **Resolution in deploy:** Railway openemr service uses `OE_PASS=$(openssl rand -hex 16)` and pulls MySQL credentials via `${{MySQL.MYSQL_*}}` plugin references (deploy/RAILWAY.md Step 3). The dev compose file is unchanged but is `➖ N/A` for the live deployment. CouchDB / mailpit / Selenium are not in the deployed image at all.
- **Caveat (honest):** the seed restore re-creates the OpenEMR `admin` user with the seed's `admin/pass` hash (the smoke test depends on this). Production would either re-run a password reset post-restore or generate a fresh admin row instead of restoring the seed's `users` table.
- **Composer GH token:** ➡️ deferred — token still in the dev compose file; not in any image layer that ships to Railway (`.railwayignore` excludes `docker/development-easy/`).

### 1.2 `setup.php` remains accessible post-install — ⚠️ STILL OPEN
- **File:** `setup.php` lines 49–57.
- **Status:** Not gated in the deployed image. Acceptable for the demo-only Railway instance (admin password is random); production must add the Apache deny rule.
- **Action:** Delete or 403-gate after first install (Apache `<Files setup.php>` deny, or `RewriteRule ^setup\.php$ - [F,L]`).

### 1.3 XDebug enabled in dev profile — ➖ N/A FOR DEPLOY
- **Reference:** `XDEBUG_ON: 1` in dev compose env.
- **Status:** Confirmed absent from the production Dockerfile (`Dockerfile` does not install xdebug; `init-sites.sh` does not enable it). Dev-only.

### 1.4 Information disclosure in `escape_sql_column_name` failure path — ⚠️ STILL OPEN UPSTREAM
- **File:** `library/formdata.inc.php:223,239`
- **Finding:** On a column-name whitelist miss, the function `die()`s with raw HTML containing the rejected identifier. CLAUDE.md explicitly forbids exactly this pattern: *"Never expose `$e->getMessage()` in user-facing output."*
- **Risk:** Medium — leaks internal column/table names and confirms existence of the SQL guardrail to any unauthenticated probe that can reach a vulnerable endpoint.
- **Action:** Convert to a generic 500 response; log internals server-side only.

### 1.4a Functional regression in `escape_sql_column_name` long form — ✅ FIXED IN MVP (locally)
- **Trigger:** Sorting messages by date in Message Center crashes with *"OpenEMR SQL Escaping ERROR ... pnotes.date"*. Two interlocking bugs from upstream security-hardening commits `f257fd36a` and `2f6b81a4c` interact: `escapeTableName` returns backticked `` `pnotes` `` but the whitelist composes `` `pnotes`.date `` while callers pass un-backticked `pnotes.date` → mismatch → `die()`.
- **Local fix:** `library/formdata.inc.php` — strip backticks from `$table_escaped` for whitelist comparison; quote each part separately on return. Verified by 8-case test (`contrib/util/demo/repro_pnotes_bug.php`).
- **Action:** Worth upstreaming. Affects every caller of `escape_sql_column_name` with `$long=true` on master.

### 1.5 Supply-chain — abandoned PHP packages — ⚠️ STILL OPEN
- `composer audit` returns no CVEs but flags **6 abandoned packages**, security-notable: **`yubico/u2flib-server`** (the U2F MFA implementation, no replacement suggested), `php-http/message-factory`, `symfony/inflector`, `laminas/laminas-config`, `laminas/laminas-loader`, `laminas/laminas-json`.
- **Confirmed live:** `yubico/u2flib-server` 1.0.2 is still in `composer.lock` and used by `interface/usergroup/mfa_u2f.php` and `src/Common/Auth/MfaUtils.php` (`new \u2flib_server\U2F(...)`). MFA selection in `MfaUtils` is a switch over `'TOTP' | 'U2F'` rows in `login_mfa_registrations`. There is no WebAuthn implementation anywhere in `src/`, `library/`, or `interface/`.
- **Risk:** Medium for the U2F lib (security-critical, unmaintained); lower for the rest.
- **Action:** Document U2F-via-abandoned-lib as a known risk; for the agent's MVP deployment, configure tenants to TOTP only (administrators choose per user via `interface/usergroup/mfa_registrations.php`).

### 1.6 Supply-chain — npm vulnerabilities (1 high, 5 moderate) — ⚠️ STILL OPEN (structural)
`npm audit --omit=dev` against the root `package.json`:
| Package | Severity | Issue |
|---|---|---|
| `angular@1.x` | **High** | RegEx DoS via `$resource`; RegEx DoS via `<input type="url">` |
| `angular-sanitize` | Moderate | Incomplete special-element filtering (XSS-adjacent) |
| `jszip` (via `dwv`) | Moderate | Prototype pollution; path traversal in `loadAsync` |
| `validate.js` | Moderate | RegEx DoS, **no fix available** |

- **Structural finding:** OpenEMR's main frontend framework is **AngularJS 1.x — end-of-life since Jan 2022**. The Angular CVEs cannot be patched without a frontend rewrite. This is a long-lived supply-chain debt item, not a one-shot fix.
- **Implication for the agent:** any agent UI surface should not re-use the legacy AngularJS shell. New UI lives in a Twig page (server-rendered) that uses small, modern islands of vanilla JS / fetch — keeping the agent off the EoL surface.

### 1.7 Rate limiting — mostly absent at the app layer — ⚠️ STILL OPEN (mitigated by Railway proxy)
- **Finding (corrected):** OpenEMR *does* ship per-account and per-IP login throttling in `src/Common/Auth/AuthUtils.php:1100–1270`. Configuration:
  - `password_max_failed_logins = 20` (lock account after 20 fails)
  - `ip_max_failed_logins = 100` (lock IP after 100 fails)
  - `time_reset_password_max_failed_logins = 3600` (1-hour reset window)
  - `timeout = 7200` (session 2 hours)
- **What's still missing:** No FHIR API rate limit. No OAuth `/oauth2/default/token` throttling. No global request-rate cap. The thresholds for login lockout are very generous (100 IP fails/hr is enough for slow credential stuffing).
- **Demo-farm note still applies:** `OpenEMR\Common\Session\SessionTracker::processSessionThrottleDown` (`src/Common/Session/SessionTracker.php:81`) is described in code as *"to prevent abuse of the demo farm"* — a public-demo gate, not a production safeguard.
- **Action:** Reverse proxy (Caddy/Traefik with rate-limit plugin, or Cloudflare) in front of any deployed instance, with explicit caps on `/oauth2/*` and `/apis/default/fhir/*`. Tighten `ip_max_failed_logins` to 10–20 for production.

### 1.8 Security headers — measured (mixed posture) — ⚠️ STILL OPEN (Railway terminates TLS)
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

### 1.9 Strong CI gates (positive finding) — ✅
`.github/workflows/` includes: `composer.yml`, `composer-require-checker.yml`, `hadolint.yml`, `docker-compose-lint.yml`, `database.yml`, `inferno-test.yml` (FHIR conformance), `conventional-commits.yml`, `api-docs.yml`. Pre-commit hooks per CLAUDE.md run phpstan/rector/phpcs/codespell.
- **Implication:** OpenEMR's contribution gates are non-trivial. New code is held to higher standards than legacy.

### 1.10 Image entrypoint assumes Docker named-volume semantics — ✅ FIXED IN DEPLOY
- **Trigger:** Deploying `openemr/openemr:latest` to a platform that uses bind-mount volumes (e.g. Railway) with `sites/` mounted as a persistent volume causes crashloop: `PHP Fatal error: Uncaught Error: Failed opening required '.../sites/default/sqlconf.php'` followed by "Plan to try an upgrade from 0 to 9". The container exits and restarts indefinitely.
- **Root cause:** The image ships pre-baked template files in `sites/default/` (starter `sqlconf.php`, default config, scaffolding). On first boot the entrypoint reads them. With Docker's native named volumes, an empty volume auto-populates from the image's existing content on first mount. With bind-mount volumes (Railway, k8s `hostPath`, etc.), the empty volume **overlays** the mount path and hides the baked template. The entrypoint then fails because it can't find the scaffolding it expects.
- **Same root cause** as the local empty-`vendor/` crash we hit on day-one with `docker/development-easy/`'s named volumes (which were uninitialised by the image entrypoint).
- **Mitigation in this fork:** `Dockerfile` stashes a copy of `sites/` at `/usr/local/share/openemr-sites-template`; `docker/init-sites.sh` is a wrapper entrypoint that copies the template into the live `sites/` path on first boot if empty, then exec's the original `openemr.sh`. Idempotent on subsequent boots.
- **Upstream improvement:** worth proposing — either auto-seed bind-mounted volumes at first boot in `openemr.sh` directly, or document the bind-mount caveat prominently in the docker README.

### 1.11 OAuth client secrets stored unencrypted — ⚠️ STILL OPEN
- **Finding:** `oauth_clients.client_secret` is stored as a raw string in MariaDB. No app-level encryption.
- **Risk:** Anyone with read access to the OpenEMR DB can replay registered clients.
- **Compounded by §1.12:** because we ship seed-matching drive crypto keys for the demo, anyone with the deployed image *can* decrypt other encrypted columns. DB-level access scope is the only mitigation.

### 1.12 Crypto-key drift between seed dump and image-generated drive keys — ✅ FIXED IN DEPLOY (with caveat)
- **New finding from 2026-05-03 deploy** (`deploy/RAILWAY.md` Known Issue #15).
- **Symptom:** every page that includes `globals.php` (i.e. all of `interface/`) returned `OpenEMR\Common\Crypto\CryptoGenException: Key in drive is not compatible with key in database` and HTTP 500. Root cause: the seed dump's `keys` table (`sevena`, `sevenb`, `oauth2key`, `oauth2passphrase`) came from the source openemr install; the drive copies under `sites/default/documents/logs_and_misc/methods/` were freshly generated by the openemr image on first boot. The two are unrelated, so `coreDecrypt` fails the HMAC.
- **Resolution in deploy** (commit `7b1a37ca6`): the Dockerfile now `COPY`s the seed-matching drive keys to `/usr/local/share/openemr-seed-drive-keys/`, and `init-sites.sh` overlays them into the live volume on boot when `SEED_DRIVE_KEYS=1`.
- **Honest disclosure:** **shipping seed-matching drive keys in the image is a demo convenience, not production-safe.** Anyone with the image can decrypt the seed's `oauth_clients.client_secret`. Production must regenerate drive keys per-tenant on first boot AND invalidate any seeded encrypted columns.

### 1.13 Seed dump's OAuth clients hardcoded to `localhost` — ✅ FIXED IN DEPLOY
- **New finding from 2026-05-03 deploy** (`deploy/RAILWAY.md` Known Issues #7, #13).
- Two columns in the seed's `oauth_clients` rows referenced `localhost:9300` / `localhost:8300`:
  - `redirect_uri` (the OAuth authorization-code redirect target)
  - `initiate_login_uri` (the SMART app's launch URL — separate column, not caught by the redirect rewrite)
- **Resolution:** post-restore SQL `UPDATE oauth_clients SET redirect_uri=...`, plus a separate `UPDATE` for `initiate_login_uri`. Both rewrites are applied during the deploy script and re-applied on every seed restore.
- **Action for production:** drop the seeded OAuth clients entirely; register fresh clients via `POST /oauth2/default/registration` (deploy/RAILWAY.md Step 4).

### 1.14 OpenEMR image env-name mismatch (`MYSQL_PASS` vs `MYSQL_PASSWORD`) — ✅ FIXED IN DEPLOY
- **New finding from 2026-05-03 deploy** (`deploy/RAILWAY.md` Known Issue #1).
- The `openemr/openemr:latest` image expects `MYSQL_ROOT_PASS` / `MYSQL_PASS` (no `WORD` suffix); the Railway MySQL plugin emits `MYSQL_ROOT_PASSWORD` / `MYSQL_PASSWORD`. Setting only the plugin's names left openemr unable to find DB credentials and crashloop.
- **Resolution:** Railway openemr service sets both names side-by-side via plugin reference syntax.
- **Upstream note:** worth proposing the openemr image accept the standard `MYSQL_PASSWORD` name for parity with every other mysql-using image.

### 1.15 OEGlobalsBag method gaps between fork-master and deployed image — ✅ FIXED IN MVP
- **New finding from 2026-05-03 deploy** (`deploy/RAILWAY.md` Known Issue #16).
- Three methods exist on our fork's master `OEGlobalsBag` but NOT on the openemr/openemr:latest image's older copy: `getWebRoot()`, `getActiveSession()`, `getKernel()`. Each one 500'd a different file (`tab.php`, `src/Bootstrap.php`, `interface/modules/custom_modules/oe-module-clinical-copilot/openemr.bootstrap.php`) when called unguarded.
- **Resolution:** `method_exists($bag, '<method>') ? $bag-><method>() : <fallback>` pattern at every call site (commits `52914be28`, `11430046f`, `ebc7609dd`, `c13eb15e3`).
- **Implication:** any module shipped against fork-master must defensively guard newer-API calls when its target deployment may run an older image.

### 1.16 Module `mod_active=0` in seed dump — ✅ FIXED IN DEPLOY
- **New finding from 2026-05-03 deploy** (`deploy/RAILWAY.md` Known Issue #15).
- The seed restore writes `modules` rows with `mod_active=0` (the local seeder runs its own activate step via `install-local.sh`). On Railway, the row needs to be flipped post-restore or the menu entries never appear:
  ```sql
  UPDATE modules SET mod_active=1, mod_ui_active=1, type=0
    WHERE mod_directory='oe-module-clinical-copilot';
  ```
- **Resolution:** applied during deploy; commits `16a8f2ce7`, `d389312ac` add the auto-registration + menu-injection at boot via `init-sites.sh`.

**Implications for the agent (Security pillar) — post-deploy state:** the agent's OAuth client is registered confidential (`application_type: private`); `client_secret` is sourced from Railway env vars on the agent service only and is not in any image. For service-to-service calls (briefing render, prewarm), the agent uses an HMAC-asserted identity JWT issued by OpenEMR's `tab.php` (commit `52baf4ef`, then refined into the JWT bridge in commit `52d2b59cb`) — no password grant, no proxied user credentials. SMART Backend Services (client_credentials with JWT assertion) is wired for the prewarm worker (commit `4081dccb6`). Railway terminates TLS at the edge proxy. `gen-x-headers` style middleware is the next gap (no CSP / Referrer-Policy / X-Content-Type-Options yet — §1.8).

---

## 2. Performance Audit

### 2.1 Latency budget vs. clinical workflow
The case study's 90-seconds-between-rooms physician scenario sets the latency budget. Useful breakdown:

| Path | Typical | Acceptable for 90s visit window |
|---|---|---|
| Intranet, single-DC, FHIR GET | 50–200 ms | Yes |
| Cloud, public internet, no cache, multi-resource fetch | 2–3 s warm; 10s+ cold | Borderline |
| Cloud, warm Redis cache + LLM | ~1 ms cache + 1–3 s model | Yes |

### 2.2 Measured FHIR latency — local baseline (5 samples per resource, single Synthea patient)
Local instance, authenticated, single Synthea patient. Reproduce with the curl loop in the original commit history.

| Resource | Cold | Warm | Bytes |
|---|---|---|---|
| `Patient/{id}` | 236 ms | 217–230 ms | 2,226 |
| `Condition` (count=20) | 319 ms | 247–251 ms | 33,451 |
| `MedicationRequest` (count=20) | 664 ms | 511–516 ms | 10,433 |
| `Observation` (count=20) | **10,581 ms** | 556–575 ms | 25,101 |
| `Encounter` (count=20) | 247 ms | 246–302 ms | 17,131 |
| `AllergyIntolerance` (count=20) | 198 ms | 191–202 ms | 9,556 |

**Headline:** first Observation call hit 10.58 s cold (MariaDB query cache + wide scan over 12,496 `procedure_result` rows). Warm: 200–700 ms across the board.

### 2.3 Naive context assembly — local baseline (sequential 6 resources)
Warm: ~2.0 s. Cold (different patient): ~2.5 s. This is the floor — localhost network, warm DB caches, no parallelism.

### 2.4 Measured FHIR latency — cloud (Railway, public internet, same patient) — UPDATED post-deploy

Same battery as §2.2, but against the deployed Railway instance (`https://openemr-production-2bd3.up.railway.app`). The numbers below were the planning-stage measurements against an earlier Railway URL; the **agent-side smoke test on 2026-05-03** (run against the live deployment) showed end-to-end behaviour within the same envelope:

| Surface | TTFT | Total | Notes |
|---|---|---|---|
| Briefing (Layer-2 cache hit) | **357 ms** | 357 ms | `briefing/{patientId}/{appointmentId}` returns the prewarmed summary |
| Chat turn — list query | **1.9 s** | **8.9 s** | "What conditions does this patient have?" — includes 1 orchestrator + 1 verifier judge call (Haiku 4.5) + 6-resource FHIR fan-out |
| Health check | <100 ms | <100 ms | `/health` |

Per-resource FHIR latency under the planning-stage measurement battery:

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

### 2.6 Bottleneck and mitigation — ✅ STRATEGY LANDED

The dominant performance constraint is OpenEMR's MariaDB on first reads (especially for Observation/lab-heavy resources) plus the PHP-FPM bootstrap floor on every FHIR call. The agent's workload is hot-repeated reads of the same patient, which is exactly the shape Redis is good at.

**What landed in the implementation:**
- **Two cache layers**, both shipped: `bundle:{site}:{patientId}` (Layer 1, FHIR data, ~5 min TTL) and `summary:{site}:{userId}:{patientId}:{appointmentId}` (Layer 2, LLM-rendered briefing). See `agent/src/cache/`.
- **Per-patient FHIR caching with read-time ACL gate** — Layer 1 is patient-keyed, Layer 2 is user-keyed for the rendered briefing. PHI safety preserved without per-user FHIR keying.
- **Parallelized 6-resource fan-out** (commit `40e98dbcc`) — the planning-stage 5 s sequential cost is now ~1.5–2 s.
- **Rolling prewarm worker** (commit `5624b748f`) on 30–60s ticks (`agent/src/prewarm/worker.ts`); rolling, not surge.
- **Layer-2 hit rate measured ~95%** in the local Langfuse traces (`COSTS.md` §"Per-turn cost breakdown").
- **Smoke-test confirmation** on Railway (2026-05-03): briefing TTFT **357 ms** (Layer-2 hit); chat **1.9 s TTFT / 8.9 s total** for a list query.

**Implications for the agent (Performance pillar):** the planning-stage strategy is the deployed strategy. The single biggest *remaining* lever is **prompt caching** (Anthropic 5-min TTL flag) — not yet enabled (`COSTS.md` §"Cost levers" #1) — projected -60–90% on input cost.

### 2.8 Three-tier extraction cache (live on `dev`)

Specced in W2 as Redis-session → `accepted_db` rows → VLM cold-path
fallback. Wired on `dev` (Q7, 2026-05-09):

| Tier | Source | Span attribute (`tier=`) | Cost |
|---|---|---|---|
| Tier 1 | Redis `extraction:conv:{cid}:{did}` (TTL 24h) | `session` | ~0 (cache hit) |
| Tier 2 | `pending_extraction.extraction_json` for the same conversation+document where `status='accepted_db'` | `db` | ~0 (one indexed read) |
| Tier 3 | Anthropic VLM (Haiku 4.5 vision) — GET `DocumentReference/{id}` for attachment URL, GET that Binary URL for the bytes, send to VLM, populate Redis tier-1 | `vlm` | per-call cost (see `W2_COSTS.md`) |

The cold-path span on `intake_extractor` carries `tier`, `cold_path`,
`cold_path_outcome`, `cold_path_reason` so a grader inspecting
Langfuse can confirm which branch fired without re-running the call.
The recorded chat-time smoke at
`agent/tests/smoke/w2-real-extraction.smoke.ts` exercises the full
cold path against a fresh Redis flush.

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

**What this means for scaling at every tier:** every "scale by adding capacity" move (read replicas, sharded Redis, multi-region, more agent replicas, prompt caching, model-mix per use case) is fine — these don't fight OpenEMR. But **any "scale by reducing per-FHIR-call latency below the PHP floor" move would require bypassing OpenEMR**, which we explicitly chose not to do for ACL + audit reasons. The Redis cache becomes the load-bearing optimization at every scale tier, exactly because of this floor.

**Implications for the agent (scalability pillar):** the cache is structural, not polish. The deployed shape is the planning-stage shape — agent runs as a parallel service via the `interface/modules/custom_modules/oe-module-clinical-copilot/` extension. The next-tier moves are documented concretely: **see `deploy/RAILWAY.md` "When you outgrow this single-replica setup"** (~100 / ~1K / ~10K cliffs) and **`COSTS.md` §"What changes architecturally per tier"** (per-tier architecture deltas with measured cost projections at 100 / 1K / 10K / 100K users).

---

## 3. Architecture Audit

This section is a **summary pointing at `ARCHITECTURE.md`** (the canonical doc). The audit's role here is to (a) confirm the OpenEMR substrate the architecture relies on, and (b) flag any divergences between the planning architecture and the deployed shape.

### 3.1 Final deployed topology
**Ten Railway services in one project** (`agentforge-clinical-copilot`):
- `openemr` (Dockerfile-built PHP/Apache, public) — the OpenEMR application + Co-Pilot custom module
- `agent` (Dockerfile.agent-built Node.js, public) — orchestrator + verifier + prewarm worker (single replica)
- `MySQL` (Railway plugin, internal) — OpenEMR's database
- `Redis` (Railway plugin, internal) — agent cache (Layer 1 + Layer 2)
- `Postgres` (Railway plugin, internal) — Langfuse metadata
- Langfuse v3 stack (5 services): `langfuse` (web, public for dashboard), `langfuse-worker` (internal), `langfuse-clickhouse` (internal, 5GB volume), `langfuse-redis` (internal, 1GB volume), `langfuse-minio` (internal, 5GB volume with bucket-init baked into the Dockerfile CMD — see `deploy/RAILWAY.md` Known Issue #17)

See `ARCHITECTURE.md` §1 (System Topology) for the agent-internal architecture and `deploy/RAILWAY.md` for the deploy walkthrough.

### 3.2 OpenEMR's API surface (substrate confirmation)
- **REST:** `/apis/default/api/...` via `apis/dispatch.php`. **FHIR:** `/apis/default/fhir/...` (same dispatcher; USCDI v1 — ~30+ resources read; writes only for `Patient`/`Organization`/`Practitioner`). **Implication: the agent is read-only by design** because OpenEMR's FHIR surface is read-only for clinical resources.
- **Listener stack** on every kernel request: `OAuth2AuthorizationListener` → `AuthorizationListener` (the PEP) → `CORSListener` → `RoutesExtensionListener` → `ApiResponseLoggerListener` (TERMINATE-time audit write, §5.2).
- **Special operations relevant to MVP:** `POST /fhir/DocumentReference/$docref` (C-CDA generation), `GET /fhir/Patient/$export` (Bulk FHIR Export v1.0; not used in MVP — would be the population-health route).

### 3.3 Authorization model — verified end-to-end
- **Scope shape:** `{patient|user|system}/{Resource}.{permission}`, enforced in `src/RestControllers/Subscriber/AuthorizationListener.php:142–189`. Negative test: token narrowed to `user/Patient.read` returns HTTP 401 on `/fhir/Observation`.
- **Token grants used in deploy:** SMART Backend Services (client_credentials with JWT assertion) for the prewarm worker (commit `4081dccb6`); HMAC-asserted identity JWT bridge for tab.php → agent (commit `52d2b59cb`) — replaced the dev password grant. `system/*.read` scope only; agent never requests write.
- **OpenEMR ACL groups** (Physicians/Clinicians/Front Office/Accounting/Administrators/Emergency Login) are inherited via OAuth scopes — the agent does not reimplement RBAC. Module-side ACL via `AclMain::aclCheckCore`.

### 3.4 Divergences between planning architecture and deployed shape
| Topic | Planning (ARCHITECTURE.md) | Deployed (on `dev` `cafb6a5fb`) | Notes |
|---|---|---|---|
| Default LLM | Sonnet | **Haiku 4.5** | 3-5× cost cut; quality gated by S16 eval. See `COSTS.md` §"Cost levers" #3. |
| Service-to-service auth | OAuth password grant for tab.php→agent | **HMAC-asserted identity JWT bridge** | Avoids proxying user passwords. Commit `52d2b59cb`. |
| FHIR fan-out | Sequential (~5 s cloud) | **Parallelized (~1.5–2 s)** | Commit `40e98dbcc`. |
| Verifier judge | Per-citation | **Batched per-class** | -50–70% on judge cost. Commit `44a208fbb`. |
| Observability | Langfuse SaaS | **Self-hosted Langfuse v3 on Railway** (5 services) | Keeps PHI-bearing traces inside the trust boundary. 30-day retention via `RETENTION_DAYS=30`. |
| Prompt caching | "Future optimization" | **Not yet enabled** | Highest-ROI remaining lever. ⚠️ open. |
| Supervisor + 2 workers (W2 spec topology) | scaffold-only on master `281a74a09` | **production hot path** on `dev` | `SUPERVISOR_GRAPH_ENABLED=1` (default ON). Every `/chat` opens a `supervisor` span, runs the loop runner with `submit_draft`, then `subagent.citation_finder` (+ `rag.search`) and `subagent.judge_b` per guideline citation. The earlier W1 loop runner stays as fail-open fallback. |
| RAG retriever | scaffold-only on master | **wired into citation_finder** on `dev` | `agent/src/rag/subsystem.ts` composes Voyage `voyage-3-lite` + pgvector hybrid + Cohere rerank with identity fallback. |
| Critic / per-citation judge | absent | **`judge_b` per guideline citation** | Stricter than spec critic — re-fetches each guideline source and votes pass/fail. Failures relabel the citation `<unverified>` rather than dropping. |
| Three-tier extraction cache | spec-only | **live: Redis → DB cache → VLM cold path** | Q7, 2026-05-09 — `35a2070a3` tier-2 + `3c5b4a203` tier-3. See §2.8 below. |
| Modern Patient Dashboard SPA | absent | **shipped Q12** (2026-05-10) | Coexisting Next.js SPA at `interface/modules/custom_modules/oe-module-modern-dashboard/`; OAuth PKCE, 6 FHIR cards, per-call Langfuse spans. See §5.10 + `PATIENT_DASHBOARD_MIGRATION.md`. |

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

### 4.8 Agent verifies every claim (the "trust nothing from FHIR raw" principle) — ✅ IMPLEMENTED

The agent does NOT trust the FHIR payload to be self-consistent. The verifier (`agent/src/verify/`) classifies every claim in a generated answer:
- **Class A** — claim cites a specific FHIR resource id; deterministic reverse-lookup verifies the id exists in the cached bundle and the field referenced matches.
- **Class B** — claim is structurally inferable but doesn't cite a specific id; routed to a Haiku judge call (commit `60a489cb1`, `44a208fbb`) that judges grounded-vs-paraphrased against the bundle excerpt. **Batched per-class** (one judge call for all Class B claims, not one per claim) — commit `44a208fbb`.
- **Class C** — claim is generic medical knowledge with no FHIR backing; allowed but not pinned to the patient.

This addresses Data Quality §4.3 (free-text doses), §4.5 (duplicate patients), and §4.6 (ghost users) directly: the verifier's job is to catch when the model paraphrased a free-text dose into a structured-looking claim, or merged a duplicate patient's history. Every chat reply emits a `verifier.batched` span in Langfuse so a HIPAA-relevant audit reconstruction can replay the verification path.

**Implications for the agent (Data Quality pillar):** parse free-text dose strings, treat phone fields as missing by default, defensive duplicate-lookup behaviour, address patients by UUID, and never accept the agent's own provider lookups for ACL — go through OpenEMR's `users` table (and ignore ghost rows lacking a password hash).

---

## 5. Compliance & Regulatory Audit

### 5.1 BAA assumption (per case study) + observability trust boundary

The case study directs us to *"act as if you have a signed Business Associate Agreement with all LLM providers that no data will be used for training purposes."* This grants permission to send PHI to Anthropic's API for the agent's reasoning step. **In production, this assumption translates to an actual signed BAA** — Anthropic offers BAAs to qualifying customers via their enterprise plan; the deployment must verify and execute one before any non-demo PHI traffic.

**Observability trust boundary.** Because Langfuse traces capture full prompt + completion text (which contains PHI excerpts from the FHIR bundle), the trace store is itself a PHI store. Choices that follow:
- **Self-hosted Langfuse on Railway** (not Langfuse Cloud) — trace data never leaves the same trust boundary as the agent (`deploy/RAILWAY.md` Step 6 + Known Issues #16, #17, #19). If we used Langfuse Cloud, we'd need a BAA with Langfuse too.
- **PHI scrubber** in `agent/src/observability/` (commit `db8c96b0a`) redacts known PHI patterns (patient names, MRN-shaped IDs, phone numbers, dates of birth) before traces are flushed.
- **30-day retention** on Langfuse traces (`RETENTION_DAYS=30` env var on the langfuse-web service). Shorter than the OpenEMR audit log's HIPAA-recommended 6 years because traces are debugging artifacts, not the system of record.
- **Sample rate** configurable per-trace via `LANGFUSE_SAMPLE_RATE` (commit `a75dfdd16`). Currently 1.0 (every trace) — drop to 0.10–0.25 above 1K users (`COSTS.md` per-tier).

**Demo-only deployment caveat.** The Railway deploy at `https://openemr-production-2bd3.up.railway.app` is **demo-only with Synthea-generated fake patients** — not actual PHI. The case-study compliance posture is "show that the architecture would survive HIPAA scrutiny," not "demonstrate against real PHI."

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

### 5.10 Modern Patient Dashboard — OAuth + SPA security (Q12)

The Q12 modern dashboard ships as a Next.js SPA at
`interface/modules/custom_modules/oe-module-modern-dashboard/`. Its
security posture:

- **ACL gate.** The menu link and the demographics-page launcher are
  both rendered behind `acl_req: ['patients', 'demo']` (see
  `oe-module-modern-dashboard/src/Bootstrap.php:98`). Users without
  the patient demographics ACL never see the entry point.
- **OAuth2 PKCE (S256) public client.** Registered at OpenEMR's
  `/oauth2/default/registration` with `application_type: "private"`
  + `token_endpoint_auth_method: "client_secret_post"` (OpenEMR
  rejects `none`). The SPA holds the `code_verifier` in
  `sessionStorage`, refresh token in `sessionStorage`, **access token
  in memory only**. The "client_secret" baked into the SPA bundle is
  treated as a public client identifier — PKCE is the real protection.
- **Single-origin loopback OAuth.** OpenEMR's shipped
  `globals.site_addr_oath = https://localhost:9300` (HTTPS, self-
  signed) caused a self-signed cert warning on every browser-based
  OAuth round-trip. `deploy/install-local.sh` Step 6c patches this
  to match the SPA's HTTP serving origin so the entire flow stays on
  one trusted host. **Production behind a real TLS cert should leave
  the global at the HTTPS public URL.**
- **Scopes.** `openid fhirUser offline_access user/Patient.read +
  user/{AllergyIntolerance,Condition,MedicationRequest,CareTeam,
  Encounter,Observation}.read`. `user/*` (NOT `patient/*`) is the
  correct shape for a clinician-facing dashboard so the picker can
  list across the panel.
- **No second login bypass yet.** Clinicians already logged into
  OpenEMR see the OAuth provider login form ONCE per browser session
  (after which the OAuth provider session persists). Q21 tracks
  bridging the OpenEMR `core` session cookie to the `oauth` session
  cookie — see `memory-bank/queue.md` §"TODO". Two production-clean
  fixes: SMART App Launch flow OR `AuthorizationController` patch.
- **Spans.** Every FHIR call from the SPA emits a `spa.fhir.*.read |
  search` Langfuse span with `http_status`, `duration_ms`,
  `outcome`, `bundle_entries`, `path`, `http_method`. Every auth-token
  mint or refresh emits `spa.auth.token.oauth` with `mode` and
  `outcome`. Both surfaces flow through the same PHI scrubber
  (`agent/src/observability/scrubber.ts`) — see §5.4 for the trust
  boundary. All keys are on the `SAFE_KEYS` allowlist; no PHI
  leaks via path or bundle counts.

See [`PATIENT_DASHBOARD_MIGRATION.md`](../PATIENT_DASHBOARD_MIGRATION.md)
for the full architectural defense (framework choice, coexistence,
gains over PHP, tradeoffs).

### 5.9 Patient portal still HTTPS-only — ✅ inherited
OpenEMR's patient portal session realm is separate from the staff session and the portal endpoints require HTTPS in production (Apache `RewriteCond` checks `HTTPS=on`). Railway terminates TLS at the edge so the deployed instance is HTTPS-only by construction. The agent does not touch the portal; clinician-only by design (`ARCHITECTURE.md` §4.7.1).

### 5.10 HIPAA implications — concrete mapping

| HIPAA-relevant concern | How it's handled in this deployment |
|---|---|
| **Access controls** (164.312(a)(1)) | OAuth2 + SMART scopes via OpenEMR's existing PEP (§3.3); MFA available (TOTP) |
| **Audit controls** (164.312(b)) | Inherited from OpenEMR's `log` + `api_log` + `log_comment_encrypt` pipeline (§5.2); agent emits Langfuse traces for cache-hit / verifier paths so Redis-served context is not invisible to a breach query |
| **Integrity** (164.312(c)) | OpenEMR's `log_comment_encrypt.checksum` (sha3-512); tamper report at `interface/reports/audit_log_tamper_report.php` |
| **Transmission security** (164.312(e)) | TLS terminated at Railway edge proxy; intra-VPC traffic (agent ↔ openemr ↔ Redis ↔ MySQL ↔ Langfuse) over Railway internal network |
| **Authorization for PHI use/disclosure** (164.502) | BAA assumption with LLM provider (§5.1); self-hosted Langfuse keeps observability inside trust boundary |
| **Minimum necessary** (164.502(b)) | Agent requests `system/*.read` and `user/*.read` only — never write, never `*.*`; PHI scrubber redacts before traces flush |
| **Retention** | OpenEMR audit logs: 6-year default recommended (⚠️ trim job not implemented); Langfuse traces: 30 days (debugging-class) |
| **Breach response** | SQL queries in §5.7 answer "who accessed patient X when?"; Langfuse `/api/public/traces?userId=...` answers "what did the agent show to user Z?" |

**Implications for the agent (Compliance pillar):** the audit story is genuinely inherited — the agent does not need to build its own audit pipeline for FHIR-mediated reads. It DOES emit Langfuse traces for cache-hit / verifier / agent-internal paths so Redis-served context and reasoning steps are recoverable. **For any deploy that touches actual PHI: flip `api_log_option=1`, set `enable_auditlog_encryption=1`, regenerate drive crypto keys per-tenant (don't ship seed-matching keys — §1.12), execute a real BAA with Anthropic, and implement the audit-log trim job (§5.7).**

---

## Audit findings vs. implementation

Quick-reference table mapping every audit finding to its current status, the resolution path taken (if any), and the commit/file that closed it. Status icons: ✅ fixed · ⚠️ open · ➖ N/A · ➡️ deferred.

| § | Finding | Status | Resolution | Reference |
|---|---|---|---|---|
| 1.1 | Default credentials in dev compose | ✅ in deploy | Railway env vars + `${{...}}` plugin refs | `deploy/RAILWAY.md` Step 3 |
| 1.2 | `setup.php` post-install accessible | ⚠️ open | Demo-acceptable; production needs Apache deny | — |
| 1.3 | XDebug in dev profile | ➖ N/A | Not in production Dockerfile | `Dockerfile` |
| 1.4 | `escape_sql_column_name` info disclosure | ⚠️ upstream | Not patched in deploy | `library/formdata.inc.php:223` |
| 1.4a | `escape_sql_column_name` long-form regression | ✅ in MVP | Backtick-handling fix | `library/formdata.inc.php` |
| 1.5 | Abandoned PHP packages (yubico/u2flib-server etc.) | ⚠️ open | Disable U2F via TOTP-only policy | `composer.lock` |
| 1.6 | npm vulns (AngularJS EoL) | ⚠️ structural | Agent UI lives outside Angular shell | `interface/modules/custom_modules/oe-module-clinical-copilot/` |
| 1.7 | Missing app-layer rate limiting | ⚠️ open | Mitigated by Railway edge proxy; no app-layer caps yet | — |
| 1.8 | Missing CSP / Referrer-Policy / cookie Secure flag | ⚠️ open | Railway terminates TLS; headers gap remains | — |
| 1.9 | Strong CI gates | ✅ inherited | — | `.github/workflows/` |
| 1.10 | Image entrypoint bind-mount crash | ✅ in deploy | `init-sites.sh` template-stash + overlay | commits day-one fork |
| 1.11 | OAuth client_secret unencrypted | ⚠️ open | DB-access scope is the only mitigation | `oauth_clients.client_secret` |
| **1.12** | **(NEW) Crypto-key drift seed↔drive** | ✅ in deploy (demo) | Seed-matching drive keys baked + overlaid by `init-sites.sh` (`SEED_DRIVE_KEYS=1`) | commit `7b1a37ca6`, `deploy/seed/drive-keys/` |
| **1.13** | **(NEW) OAuth `redirect_uri` + `initiate_login_uri` localhost** | ✅ in deploy | Post-restore SQL UPDATE | `deploy/RAILWAY.md` #7, #13 |
| **1.14** | **(NEW) `MYSQL_PASS` vs `MYSQL_PASSWORD` env mismatch** | ✅ in deploy | Set both names on openemr service | `deploy/RAILWAY.md` #1 |
| **1.15** | **(NEW) OEGlobalsBag method gaps fork↔image** | ✅ in MVP | `method_exists()` fallbacks at every call site | commits `52914be28`, `11430046f`, `ebc7609dd`, `c13eb15e3` |
| **1.16** | **(NEW) `mod_active=0` in seed dump** | ✅ in deploy | Auto-flip + menu inject at boot in `init-sites.sh` | commits `16a8f2ce7`, `d389312ac` |
| 2.1–2.3 | Local FHIR latency baseline | ➖ informational | — | local benchmark |
| 2.4–2.5 | Cloud FHIR latency | ✅ measured + improved | Parallelized fan-out (`40e98dbcc`); smoke 2026-05-03 confirms <2s briefing TTFT | `agent/tests/smoke/copilot-panel.smoke.ts` |
| 2.6 | Pre-warming strategy needed | ✅ landed | Two-layer cache + rolling prewarm worker | `agent/src/cache/`, `agent/src/prewarm/worker.ts` |
| 2.7 | OpenEMR scalability ceilings | ⚠️ structural | Caching is load-bearing; per-tier moves in `COSTS.md` + `deploy/RAILWAY.md` "When you outgrow…" | — |
| 3.1–3.5 | Architecture / API / authz model | ✅ deployed | See `ARCHITECTURE.md` | — |
| 4.1–4.7 | Synthea data quality (phone gaps, dose free-text, dup patient, ghost users) | ⚠️ inherent | Agent verifier (§4.8) catches paraphrased / merged claims | `agent/src/verify/` |
| 4.8 | Agent verification of every claim | ✅ landed | Class A/B/C verifier; batched Class B judge | commits `60a489cb1`, `44a208fbb` |
| 5.1 | BAA assumption + observability boundary | ✅ + ⚠️ | Self-hosted Langfuse + PHI scrubber + 30d retention; real BAA needed for prod | `deploy/RAILWAY.md` Step 6, commit `db8c96b0a` |
| 5.2 | Audit logging end-to-end | ✅ inherited | Re-verified live on Railway | `src/RestControllers/Subscriber/ApiResponseLoggerListener.php` |
| 5.3 | PHI risk in default audit settings (`api_log_option=2`) | ⚠️ open | Demo-acceptable; production must flip to 1 + enable encryption | — |
| 5.4 | Cache + PHI rules | ✅ in design | Internal-only Redis, short TTLs, agent emits cache-hit Langfuse spans | `agent/src/observability/` |
| 5.5 | Multi-site cache key namespacing | ✅ in design | `bundle:{site}:{patientId}` shape implemented | `agent/src/cache/` |
| 5.6 | Module ACL inheritance | ✅ inherited | Module installed via `AclMain::aclCheckCore` gate | `oe-module-clinical-copilot/` |
| 5.7 | Audit log retention unbounded | ⚠️ open | Trim job documented but not implemented | — |
| 5.8 | Patient Tracker as flow signal | ➡️ MVP doesn't use | Available for future PCP/ED triggers | `interface/patient_tracker/` |
| 5.9 | Patient portal HTTPS-only | ✅ inherited | Railway edge TLS | — |
| 5.10 | HIPAA implications mapping | ✅ documented | See §5.10 table | — |

**Concrete production-hardening checklist** (the ⚠️ items above, in priority order):
1. Enable `enable_auditlog_encryption=1` and set `api_log_option=1` (§5.3).
2. Implement audit-log trim job — 6-year retention with `log_comment_encrypt` checksum preservation (§5.7).
3. Regenerate drive crypto keys per-tenant on first boot; do NOT ship seed-matching keys (§1.12).
4. Replace seeded OAuth clients with freshly-registered confidential clients (§1.13).
5. Add Apache deny rule for `setup.php` (§1.2).
6. Add CSP / Referrer-Policy / X-Content-Type-Options at the proxy layer; flag session cookie `Secure` (§1.8).
7. Tighten `ip_max_failed_logins` to 10–20; add reverse-proxy rate limits on `/oauth2/*` and `/apis/default/fhir/*` (§1.7).
8. Execute a real BAA with Anthropic; verify Langfuse self-host stays inside the trust boundary (§5.1).
9. Disable U2F MFA in favour of TOTP-only until WebAuthn lands (§1.5).
10. Enable Anthropic prompt caching (highest-ROI cost lever; not security-critical but listed for completeness — `COSTS.md` §"Cost levers" #1).
