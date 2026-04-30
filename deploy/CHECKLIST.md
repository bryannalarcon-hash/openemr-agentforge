# AgentForge Clinical Co-Pilot — Deployment Runbook

**Reference:** `ARCHITECTURE.md` §6.2 pre-deployment checklist (this file is the mechanically-verifiable version).
**Platform:** Railway ([railway.app](https://railway.app))
**Guide:** See `DEPLOYMENT.md` for full step-by-step Railway setup instructions.
**Secrets:** See `deploy/secrets.template.env` for every required environment variable.

Mark each checkbox as you complete it. All probe scripts live in `deploy/probes/`.

---

## Pre-flight: local tooling

- [ ] Railway CLI installed: `npm install -g @railway/cli` (or `brew install railway`)
- [ ] `mysql` CLI available (for the audit-config probe in CI / manual verification)
- [ ] `curl` and `wget` available (for health probes)
- [ ] Logged in to Railway: `railway login`
- [ ] Project linked: `railway link` (or set `RAILWAY_PROJECT_ID` env var)

Verify:
```bash
railway whoami
railway status
```

---

## Section A — OpenEMR service

### A1. Vendor directory baked into the image

**Why:** An empty `vendor/` at runtime causes autoload failures on Railway's bind-mount volumes.

- [ ] Confirm the base image (`openemr/openemr:latest`) includes a pre-installed `vendor/` at `/var/www/localhost/htdocs/openemr/vendor/`.

Verify:
```bash
railway run --service openemr -- php -r "require '/var/www/localhost/htdocs/openemr/vendor/autoload.php'; echo 'autoload OK';"
```

---

### A2. `sites/` volume seeded on first boot

**Why:** Railway bind-mount volumes start empty; `init-sites.sh` copies the template on first boot.

- [ ] Check Railway deploy logs for the line: `init-sites: ... seeding from ...`
- [ ] Confirm `/var/www/localhost/htdocs/openemr/sites/default/sqlconf.php` exists after first boot.

Verify (shows non-zero file size if seeded):
```bash
railway run --service openemr -- ls -la /var/www/localhost/htdocs/openemr/sites/default/sqlconf.php
```

---

### A3. All dev credentials rotated

**Why:** Dev-compose defaults (`admin`/`pass`, `root`/`root`) must never reach production.

- [ ] `OE_PASS` set to a strong unique password in Railway secrets (not `pass`).
- [ ] `MYSQL_PASSWORD` and `MYSQL_ROOT_PASSWORD` set to strong unique passwords (not dev defaults).
- [ ] No GitHub Composer token (`GITHUB_TOKEN` or `COMPOSER_AUTH`) present on the `openemr` service.

Verify (should print nothing):
```bash
railway variables --service openemr | grep -iE "(pass|password|token)" | grep -iE "(pass$|password$|^pass)"
# Expected: only your rotated values appear — no literal "pass" or "root"
```

---

### A4. `setup.php` locked down (returns 403)

**Why:** `setup.php` exposes DB credentials and schema tools. Must be inaccessible post-install.

- [ ] Confirm `setup.php` returns HTTP 403.

Verify (automated probe — requires `RAILWAY_URL` set):
```bash
export RAILWAY_URL=https://<your-openemr-domain>.up.railway.app
bash deploy/probes/setup-locked.sh
```

Or manually:
```bash
curl -o /dev/null -s -w "%{http_code}" https://<your-openemr-domain>.up.railway.app/setup.php
# Expected: 403
```

---

### A5. Persistent volume for `sites/` and MySQL data

**Why:** Stateless containers lose data on redeploy unless a volume is attached.

- [ ] `openemr` service has a Railway volume mounted at `/var/www/localhost/htdocs/openemr/sites`.
- [ ] `mysql` plugin's data directory is persisted (Railway manages this automatically for plugins).

Verify in Railway dashboard: openemr service → **Volumes** tab → confirm volume listed.

---

## Section B — OpenEMR Globals: PHI-safe audit settings

> These globals prevent full FHIR JSON (including patient records) from being written into the audit log table in plaintext. Default Railway deploys inherit OpenEMR defaults, which are **not** HIPAA-safe. You must override both settings.

### B1. `api_log_option = 1` (Minimal Logging)

**Why:** Default `api_log_option=2` logs complete FHIR request/response bodies — full patient records — into `api_log.request_body` and `api_log.response`. Setting 1 captures only metadata (method, path, user, timestamp), not the body.

- [ ] `api_log_option` set to `1` in OpenEMR Globals.

Set via OpenEMR admin UI:
```
Admin → Globals → Logging → API log option → Minimal Logging (1)
```

Or via MySQL:
```sql
UPDATE globals SET gl_value = '1' WHERE gl_name = 'api_log_option';
```

Verify (automated probe — requires MySQL CLI):
```bash
export MYSQL_HOST=... MYSQL_PORT=3306 MYSQL_USER=... MYSQL_PASSWORD=... MYSQL_DATABASE=openemr
bash deploy/probes/audit-config.sh
```

---

### B2. `enable_auditlog_encryption = 1`

**Why:** Default is off. When enabled, audit log payloads are encrypted at rest in MariaDB, protecting patient UUIDs and SQL snippets that land in `log.comments`.

- [ ] `enable_auditlog_encryption` set to `1` in OpenEMR Globals.

Set via OpenEMR admin UI:
```
Admin → Globals → Logging → Enable Audit Log Encryption → Yes (1)
```

Or via MySQL:
```sql
UPDATE globals SET gl_value = '1' WHERE gl_name = 'enable_auditlog_encryption';
```

---

### B3. `enable_auditlog = 1` (HIPAA access trail)

**Why:** Default is on; verify it has not been disabled. Required for HIPAA audit trail.

- [ ] `enable_auditlog` is `1`.

Verify:
```sql
SELECT gl_name, gl_value FROM globals WHERE gl_name = 'enable_auditlog';
-- Expected: 1
```

---

### B4. `audit_events_query = 1` (HIPAA query-trail completeness)

**Why:** Keeps query events in the audit trail; combined with `enable_auditlog_encryption` the SQL with patient UUIDs is stored encrypted.

- [ ] `audit_events_query` is `1` (default; confirm not disabled).

Verify:
```sql
SELECT gl_name, gl_value FROM globals WHERE gl_name = 'audit_events_query';
-- Expected: 1
```

---

## Section C — Agent service

### C1. Anthropic API key scoped to `agent` only

**Why:** The Anthropic key authorises per-token billing and must not be accessible to OpenEMR PHP or Langfuse.

- [ ] `ANTHROPIC_API_KEY` is set on the `agent` service.
- [ ] `ANTHROPIC_API_KEY` is NOT set on `openemr`, `langfuse`, or any other service.

Verify:
```bash
railway variables --service openemr | grep ANTHROPIC
# Expected: no output

railway variables --service langfuse | grep ANTHROPIC
# Expected: no output

railway variables --service agent | grep ANTHROPIC
# Expected: ANTHROPIC_API_KEY=sk-ant-...
```

---

### C2. OAuth client registered and enabled in OpenEMR

**Why:** The agent needs OAuth `client_credentials` + `authorization_code` grants to call the FHIR API.

- [ ] OAuth client registered:
  ```bash
  curl -X POST https://<openemr-domain>/oauth2/default/registration \
    -H "Content-Type: application/json" \
    -d '{"application_type":"private","grant_types":["client_credentials","authorization_code"],"client_name":"agentforge","redirect_uris":["https://<agent-domain>/oauth/callback"],"scope":"system/*.read patient/*.read openid"}'
  ```
- [ ] OAuth client enabled:
  ```sql
  UPDATE oauth_clients SET is_enabled=1 WHERE client_id='<OAUTH_CLIENT_ID>';
  ```
- [ ] `OAUTH_CLIENT_ID` and `OAUTH_CLIENT_SECRET` set on the `agent` service in Railway secrets.

---

### C3. Agent health check passes

Verify (automated probe):
```bash
export RAILWAY_URL=https://<agent-domain>.up.railway.app
bash deploy/probes/health.sh
```

---

### C4. Agent ready check passes

Verify (automated probe):
```bash
export RAILWAY_URL=https://<agent-domain>.up.railway.app
bash deploy/probes/ready.sh
```

---

## Section D — Langfuse + Postgres

### D1. `langfuse-postgres` has no public ingress

**Why:** The trace database contains PHI (self-hosted Langfuse is the justified exception per `ARCHITECTURE.md` §4.15 — PHI stays in the VPC). It must never be reachable from the public internet.

- [ ] Railway dashboard: `langfuse-postgres` service → **Settings** → **Networking** → no public domain assigned.

Verify:
```bash
railway domain --service langfuse-postgres
# Expected: no domain / "No public domain"
```

---

### D2. Langfuse service deployed and reachable internally

- [ ] `langfuse` service deployed from `langfuse/langfuse:latest`.
- [ ] `DATABASE_URL` linked from `langfuse-postgres` plugin (Railway reference syntax).
- [ ] `NEXTAUTH_SECRET` and `SALT` set (see `deploy/secrets.template.env`).
- [ ] `RETENTION_DAYS=30` set.
- [ ] First-run admin account created via Langfuse UI.

Verify Langfuse health endpoint (internal — run from within the Railway private network or via `railway run`):
```bash
railway run --service agent -- wget -qO- http://langfuse.railway.internal:3000/api/public/health
# Expected: {"status":"OK"}
```

---

### D3. Agent emits traces to Langfuse

- [ ] `LANGFUSE_SECRET_KEY`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_BASE_URL` set on `agent` service.
- [ ] `LANGFUSE_BASE_URL` is the **internal** URL (`http://langfuse.railway.internal:3000`), NOT the public domain.
- [ ] Send a test request to the agent and confirm a new trace appears in the Langfuse UI.

---

### D4. Langfuse Postgres daily backups enabled

**Why:** Trace data is an audit resource; loss is unrecoverable without backups.

- [ ] Railway dashboard: `langfuse-postgres` service → **Backups** → **Enable daily backups**.

---

### D5. MySQL daily backups enabled

- [ ] Railway dashboard: `mysql` service → **Backups** → **Enable daily backups**.

---

## Section E — Backup configuration summary

| Data store | Backup method | Frequency | Retention |
|---|---|---|---|
| MySQL (`openemr` patient data) | Railway plugin daily snapshot | Daily | Railway default (7 days); extend in dashboard |
| Langfuse Postgres (trace store) | Railway plugin daily snapshot | Daily | Railway default (7 days); extend in dashboard |
| OpenEMR `sites/` volume | Manual: `tar -czf sites-backup-$(date +%Y%m%d).tgz sites/` | Weekly minimum | Off-platform storage (S3 bucket or similar) |

Manual OpenEMR DB backup (run as needed):
```bash
railway run --service mysql -- mysqldump -u "$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE" > openemr-$(date +%Y%m%d).sql
```

---

## Section F — Post-deploy smoke tests (automated)

Run the full automated eval suite against the deployed environment:

```bash
export RAILWAY_URL=https://<agent-domain>.up.railway.app
cd agent
npm run eval:deploy
```

Expected output when all probes pass:
```
[eval:deploy] health    PASS  (HTTP 200)
[eval:deploy] ready     PASS  (HTTP 200)
[eval:deploy] audit-config  PASS  (api_log_option=1, enable_auditlog_encryption=1)
[eval:deploy] setup-locked  PASS  (HTTP 403)
[eval:deploy] 4/4 probes passed
```

When `RAILWAY_URL` is not set (e.g., on feature-branch PRs):
```
[eval:deploy] skipped — set RAILWAY_URL to run deploy probes
```
Exit code 0 in both cases.

---

## Secret rotation procedure

1. Generate a new value (use `openssl rand -base64 32` for secrets, rotate API keys in their respective consoles).
2. Update the Railway secret: `railway variables set KEY=newvalue --service <service>`.
3. Redeploy the affected service: `railway redeploy --service <service>`.
4. Verify the service is healthy: `railway status --service <service>`.
5. Record the rotation date in your audit log.

---

## References

- `DEPLOYMENT.md` — full step-by-step Railway setup guide (GitLab mirror, Railway integration, first deploy)
- `deploy/secrets.template.env` — every required secret documented with scope and rotation notes
- `deploy/railway.json` — reference service topology (6 services, ingress posture, volumes)
- `ARCHITECTURE.md` §6 — deployment topology rationale
- `AUDIT.md` §5.3 — PHI risk in default audit settings (justification for B1–B4 above)
- `deploy/probes/` — automated probe scripts for health, ready, audit-config, setup-locked
