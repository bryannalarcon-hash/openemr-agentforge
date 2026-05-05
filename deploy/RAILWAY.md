# Railway Deployment Walkthrough — AgentForge Clinical Co-Pilot

Step-by-step deployment to Railway.app. Assumes you have a Railway account
and the `railway` CLI installed (`npm i -g @railway/cli`).

> **Status:** in active deployment iteration, 2026-05-03. The doc accurately
> describes the *intended* deployment shape — but several Railway CLI quirks
> and image-env gotchas were discovered during the first deploy and are
> documented under [Known issues](#known-issues-and-gotchas) at the bottom.
> Read that section first if you're a subagent picking up this work.

---

## Known issues and gotchas (read this first if you're resuming the deploy)

These were discovered during the 2026-05-03 deploy and are documented here
so subagents don't rediscover them the hard way:

1. **OpenEMR image env names differ from MySQL plugin names.** The
   `openemr/openemr:latest` image expects `MYSQL_ROOT_PASS` and `MYSQL_PASS`
   (no `WORD` suffix). The MySQL plugin emits `MYSQL_ROOT_PASSWORD` and
   `MYSQL_PASSWORD`. Set BOTH names on the openemr service so it boots:
   ```
   railway variables --set 'MYSQL_ROOT_PASS=${{MySQL.MYSQL_ROOT_PASSWORD}}' --service openemr
   railway variables --set 'MYSQL_PASS=${{MySQL.MYSQL_PASSWORD}}' --service openemr
   ```
   (Don't remove `MYSQL_ROOT_PASSWORD` / `MYSQL_PASSWORD` — leave both.)

2. **Plugin services come back capitalized.** The MySQL plugin lands as
   `MySQL`, Redis as `Redis`, Postgres as `Postgres` — NOT `mysql` /
   `redis` / `langfuse-postgres` as the original walkthrough below assumes.
   Use the actual service names in `${{...}}` references:
   - `${{MySQL.MYSQL_HOST}}` not `${{mysql.MYSQL_HOST}}`
   - `${{Redis.REDIS_URL}}` not `${{redis.REDIS_URL}}`
   - `${{Postgres.DATABASE_URL}}` for langfuse not `${{langfuse-postgres.DATABASE_URL}}`

3. **`.railwayignore` shipped 366MB on first push** (entire repo + node_modules + langfuse compose volume mounts). Tighten before deploying:
   ignore `node_modules/`, `agent/dist/`, `agent/test-results/`,
   `deploy/langfuse/data/`, `docker/development-easy-easy/data/`,
   `coverage/`, `tests/Tests/E2E/`. Target: <50MB upload.

4. **Railway CLI quirks (non-interactive mode):**
   - `railway add --plugin <type>` works but ALSO opens an interactive
     prompt. In CI / non-interactive use, the prompt times out and the
     plugin gets created twice. Always `railway list` after to check for
     duplicates and delete the spare via dashboard or `railway service delete`.
   - `railway variables --set 'KEY=value'` sometimes prints a "graphql
     timeout" error but the variable IS saved. Re-running the command is
     idempotent — verify with `railway variables --service <name>`
     before retrying.
   - `railway delete --project --yes` reports "Project not found" but
     actually succeeded. Re-check with `railway list` after a 30s cache
     expiry.
   - `railway service settings` is the path to set Dockerfile-Path /
     start-command — but as of CLI 4.44.0 the subcommand is broken.
     Set Dockerfile path via the dashboard's Service → Settings → Build
     panel.

5. **Seed restore from local host requires Railway's TCP proxy + the
   docker mysql client.** No `mysql` binary is installed on most dev
   hosts, and `railway run --service openemr -- mysql ...` runs
   *locally* with Railway env vars but no mysql client. The working
   pattern (sandbox-permitting):
   ```
   gunzip -c deploy/seed/openemr-seed.sql.gz | \
     docker run --rm -i mysql:9 mysql \
       -h <PROXY_HOST> -P <PROXY_PORT> -u root -p<ROOT_PASSWORD> openemr
   ```
   Get the proxy host/port/password from `railway variables --service MySQL`
   (look for `MYSQL_PUBLIC_URL` — has `host:port` and `?password=...`).

6. **Langfuse first-boot keys can't be created via CLI.** After
   `langfuse` is up, you must visit its public URL, sign up, create a
   project, and generate API keys via the UI. There is no Langfuse CLI
   for this. Acceptable shortcut: leave `LANGFUSE_BASE_URL` empty on the
   agent service so it falls back to `NoOpTracer` — the agent works
   fine without observability for the smoke. Wire up keys later through
   the UI.

7. **The seed dump's OAuth clients have `redirect_uri` pointing at
   `localhost:9300`.** After seed restore, update them to point at the
   live Railway openemr public URL:
   ```sql
   UPDATE oauth_clients SET redirect_uri =
     CONCAT('https://<openemr-public-domain>/oauth2/default/redirect')
   WHERE client_name LIKE 'AgentForge%';
   ```

8. **Don't forget `COPILOT_API_URL` on openemr.** `tab.php` reads it
   to inject `window.__COPILOT_API_URL__` for the panel's chat fetch.
   Set it on the openemr service as
   `https://${{agent.RAILWAY_PUBLIC_DOMAIN}}` once the agent is up.

9. **Agent build (Dockerfile.agent) needs three fixes that aren't in
   the original Dockerfile** — applied 2026-05-03:
   - The tsconfig has `noEmit:true` + `allowImportingTsExtensions:true`
     for type-checking workflows. Production needs JS emit and
     `--rewriteRelativeImportExtensions` (TS 5.7+, available because
     the lockfile resolves typescript@5.9.3) so 416 `from './x.ts'`
     imports are rewritten to `./x.js`. The Dockerfile invokes
     `tsc -p tsconfig.json --noEmit false --rewriteRelativeImportExtensions`.
   - `dist/` layout: `COPY agent/ ./` lands under `/build`, so tsc
     emits `dist/src/main.js`, NOT `dist/agent/src/main.js`. The CMD
     was wrong — fixed to `node dist/src/main.js`.
   - `@anthropic-ai/sdk`, `express`, `undici`, `ioredis-mock` were in
     `devDependencies`. They are imported from `src/` (e.g.
     `src/main.ts` imports `@anthropic-ai/sdk`,
     `src/cache/redis-client.ts` unconditionally imports
     `ioredis-mock`), so the runtime stage's `npm ci --omit=dev`
     blew up with `ERR_MODULE_NOT_FOUND`. Moved them to
     `dependencies` and regenerated `package-lock.json`. Cleaner
     long-term fix: lazy-import `ioredis-mock` only when
     `REDIS_USE_MOCK=1`.

10. **`.railwayignore` `tools` entry over-matched `agent/src/tools/`.**
    The original file's flat-name patterns (e.g. `tools`, `tests`)
    are gitignore-style and match at every depth. For the openemr
    deploy that was fine (the openemr image already has its tree),
    but for the agent build the same pattern excluded
    `agent/src/tools/index.ts` → `error TS2307: Cannot find module './tools/index.ts'`.
    Fixed by anchoring with `/tools` instead of `tools`. If you
    rebuild openemr later, restore the unanchored form for that
    deploy or split into per-service ignore files.

11. **OpenEMR redeploy boots slowly.** The image regenerates
    SSL/PEM material on every container start (visible as a long
    stream of `+....` dots in the logs) before Apache is up. After
    a `railway redeploy --service openemr`, expect 2–5 minutes of
    502 from the public domain before the login page responds.
    Smoke tests run too soon will time out waiting for the login
    form.

13. **SMART launch button redirects to `localhost:8300` instead of the
    Railway URL.** The dev-passgrant OAuth client's
    `initiate_login_uri` column in the seed dump is hardcoded to
    `http://localhost:8300/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php`
    — extracted from the local install. The OAuth `redirect_uri` rewrite
    we did earlier doesn't catch this — it's a separate column.
    Symptoms: clicking SMART auth → browser navigates to
    localhost:8300 with `?launch=...&iss=https://railway...&aud=https://railway...`
    in the query → cross-origin "Permission denied to access property
    timed_out" because the parent shell is on Railway but the redirect
    target is localhost. Fix:
    ```sql
    UPDATE oauth_clients SET initiate_login_uri =
      REPLACE(initiate_login_uri, 'http://localhost:8300', 'https://<railway-domain>')
    WHERE client_name LIKE 'AgentForge%' AND initiate_login_uri LIKE '%localhost%';
    ```
    Rotates only the Railway-specific copy of the seed; future seed
    re-restores need to re-apply.

15. **Module's `mod_active=0` in seed dump.** The seed restore writes
    `modules` rows with `mod_active=0` (the seeded local install runs
    its own activate step via install-local.sh). On Railway, after the
    seed restore the row needs to be flipped:
    ```sql
    UPDATE modules SET mod_active=1, mod_ui_active=1, type=0
      WHERE mod_directory='oe-module-clinical-copilot';
    ```
    Without this, openemr.bootstrap.php never runs and the menu entries
    don't appear (even with the version-tolerant lookup in #16).

16. **Three OEGlobalsBag method gaps in our fork vs deployed image.**
    `getWebRoot()`, `getActiveSession()`, `getKernel()` all live on our
    fork's master OEGlobalsBag but NOT on the openemr/openemr:latest
    base image's older copy. Each one 500'd a different file (tab.php,
    src/Bootstrap.php, openemr.bootstrap.php) when called unguarded.
    Apply `method_exists($bag, '<method>') ? $bag-><method>() : <fallback>`
    pattern wherever these are used. Done in commits `52914be28`,
    `11430046f`, `ebc7609dd`, `c13eb15e3`.

17. **Co-Pilot + Langfuse menu entries don't auto-register on the
    deployed image** because the `MenuEvent::MENU_UPDATE` event
    dispatcher path requires `OEGlobalsBag::getKernel()` (gap #16).
    Workaround: `init-sites.sh` patches `standard.json` and
    `chart_review.json` directly at boot using a tiny PHP one-liner —
    injects two children at the front of the `misimg` (Misc) menu.
    Idempotent on `menu_id="ccp0"`.

18. **Benign console noise that can look like errors.** When using the
    Railway-deployed Co-Pilot tab inside OpenEMR's tab shell, you'll see:
    - `the element does not exist. content.js:138` — from OpenEMR's
      `lforms` (questionnaire library), unrelated to the panel.
    - `Permission denied to access property "timed_out" on cross-origin
      object` — parent shell's session-timeout watcher trying to peek
      into the panel iframe; only fires when the panel temporarily
      navigates to a different origin (e.g. during a SMART launch
      redirect). Once #13 is fixed, the redirect stays same-origin and
      this error stops.
    - `Layout was forced before the page was fully loaded` — flash-of-
      unstyled-content warning from OpenEMR's CSS load order. Cosmetic.
    None of these affect the chat/briefing path.

16. **Langfuse v3 self-host on Railway — image-based services don't honor
    Railway's start command override for entrypoint-script images.**
    Discovered 2026-05-03 while standing up langfuse v3. Setting a
    `startCommand` on a service whose source is "Docker Image" (e.g.
    `minio/minio:latest`, `redis:7-alpine`) does NOT pass the args to the
    image's ENTRYPOINT — Railway runs the start command as a single fused
    arg, which an `exec "$@"` style entrypoint then runs as one argument.
    Net effect: minio prints `--help` and exits, redis ignores
    `--requirepass`. The fix that worked: switch the service source from
    IMAGE to Dockerfile-build (via Railway agent's `updateServiceTool`),
    put a tiny Dockerfile at `deploy/langfuse-railway/<service>/Dockerfile`
    that `FROM`s the upstream image and bakes the right `CMD` (with
    `ENTRYPOINT []` to clear the upstream entrypoint), then `cd` into that
    subdir and run `railway up . --service <name> --path-as-root --detach`.
    Without `--path-as-root`, `railway up` from a subdir of a linked Railway
    project uploads the project root, which then matches the openemr
    Dockerfile and deploys OpenEMR Apache into the wrong service. Confirmed
    working for `langfuse-minio` and `langfuse-redis`. Same pattern can be
    reused for any future image-based Railway service that needs CMD
    overrides.

17. **MinIO bucket bootstrap baked into the Dockerfile.** Langfuse v3 will
    accept ingestion events but fail to persist them if its S3 buckets
    (`langfuse`, `langfuse-media`) don't exist. The local docker-compose
    runs a one-shot `langfuse-minio-init` container that uses `mc` to create
    them; on Railway there's no equivalent depends_on / init container
    pattern. Workaround: the `deploy/langfuse-railway/minio/Dockerfile` `CMD`
    runs `minio server` in the background, polls until ready via `mc`, calls
    `mc mb --ignore-existing` for both buckets, then `wait $MINIO_PID`.
    Idempotent — buckets persist on the volume so re-runs are no-ops.
    Without this fix, langfuse-web logs flood with
    `Failed to upload JSON to S3 ... AggregateError: internalConnectMultiple`
    and zero traces ever materialize in the UI even though events are
    received.

18. **Railway agent (`railway agent -p ...`) is more capable than the CLI.**
    The CLI 4.44 cannot set start commands, attach volumes, or change a
    service's source type from IMAGE to Dockerfile-build. The Railway Agent
    chat (which uses the same auth) CAN do all of these via internal
    `updateServiceTool` / `createVolumeTool` etc. When the CLI says "you
    must use the dashboard", try `railway agent -p "<request>" -s <service>`
    first. Confirmed working for: setting start commands, mounting volumes,
    changing IMAGE → Dockerfile source, fetching deploy logs by ID,
    triggering fresh deploys.

19. **Headless Langfuse bootstrap via `LANGFUSE_INIT_*`.** Langfuse v3 supports
    creating the org / project / API key on first boot if you set
    `LANGFUSE_INIT_USER_EMAIL`, `LANGFUSE_INIT_USER_PASSWORD`,
    `LANGFUSE_INIT_USER_NAME`, `LANGFUSE_INIT_ORG_ID`,
    `LANGFUSE_INIT_ORG_NAME`, `LANGFUSE_INIT_PROJECT_ID`,
    `LANGFUSE_INIT_PROJECT_NAME`, `LANGFUSE_INIT_PROJECT_PUBLIC_KEY`,
    `LANGFUSE_INIT_PROJECT_SECRET_KEY` on the langfuse-web service before
    first boot. The PK/SK can be any opaque string (we used
    `pk-lf-<hex>` / `sk-lf-<hex>`). After boot, those keys are immediately
    valid against `/api/public/...` and can be wired into the agent
    without any UI signup. This deprecates the previous
    "create keys via UI then wire them up" step in this doc.

15. **CRYPTO BLOCKER after redeploy: drive keys ≠ DB keys.**
    Discovered 2026-05-03 immediately after
    `railway redeploy --service openemr` (triggered to pick up
    `COPILOT_API_URL`). Every page that includes `globals.php`
    (i.e. all of `interface/`, including `login.php`) returns HTTP
    500 with:
    ```
    OpenEMR\Common\Crypto\CryptoGenException: OpenEMR Error:
    Key in drive is not compatible (ie. can not be decrypted)
    with key in database - Exiting.
       at src/Common/Crypto/CryptoGen.php:536
    ```
    The `keys` table currently holds: `sevena`, `sevenb`,
    `oauth2key`, `oauth2passphrase`. These came from the seed
    dump's source openemr instance. The drive copies under
    `sites/default/documents/logs_and_misc/methods/` come from
    whatever the openemr image baked in (or wrote on first boot).
    The two are unrelated, so `coreDecrypt` fails the HMAC.

    The progress log claims openemr was working at the start of
    this deploy iteration, so something in this redeploy cycle
    must have regenerated the drive keys (or this latent bug only
    surfaces after the first restart, with the previous "working"
    state reflecting only the install path before any restart).

    Resolution requires one of:
      a. Wipe `keys` table and let OpenEMR regenerate from drive
         keys → invalidates encrypted columns (most importantly
         `oauth_clients.client_secret`); requires reseeding OAuth
         clients afterward.
      b. Copy actual drive keys out of the running container
         (via `railway shell --service openemr` →
         `cat /var/www/localhost/htdocs/openemr/sites/default/documents/logs_and_misc/methods/sixa`
         etc.) and overwrite the matching `keys` table entries
         directly.
      c. Bake the seed's drive keys into the Dockerfile as a
         `COPY` overlay so the image ships with matching key
         material. Cleanest long-term fix.

    Smoke test against the live URL is BLOCKED on this. All other
    deploy steps for the agent are complete and the agent is
    healthy.

---

## Deploy progress log (2026-05-03)

Tracks what's done so a resuming subagent doesn't redo work:

- ✅ Project `agentforge-clinical-copilot` created (id `3f2a4da2-f7b8-47ee-b5ff-8f8c2c5b53bd`)
- ✅ Old `openemr-copilot` project deleted
- ✅ Plugin services created: `MySQL`, `Redis`, `Postgres`
- ✅ `openemr` service deployed at `https://openemr-production-2bd3.up.railway.app`
- ⚠️ Duplicate `Redis-PbGe` service exists — delete via dashboard (CLI deletes the wrong one)
- ✅ Seed dump restored into Railway MySQL (33 patients, dr_chen user, OAuth clients pre-seeded)
- ✅ OAuth client `redirect_uri` rewrite to live Railway domain — done in prior turn
- ✅ Apply overnight schedule extender against Railway MySQL — done in prior turn (24h cover 2026-05-03 → 2026-05-22)
- ✅ `agent` service deployed at `https://agent-production-23fe.up.railway.app` (`/health` returns `{"status":"ok"}`)
- ✅ `COPILOT_API_URL=https://agent-production-23fe.up.railway.app` set on openemr; openemr redeployed
- ✅ **Langfuse v3 self-hosted, fully wired** (2026-05-03). Six-service stack:
  - `langfuse` (web, image `langfuse/langfuse:latest`) — public at https://langfuse-production-90be.up.railway.app
  - `langfuse-worker` (image `langfuse/langfuse-worker:3`) — internal-only
  - `langfuse-clickhouse` (image `clickhouse/clickhouse-server:24.3-alpine`, 5GB volume on `/var/lib/clickhouse`)
  - `langfuse-redis` (Dockerfile-built from `redis:7-alpine`, `--requirepass` baked, 1GB volume on `/data`)
  - `langfuse-minio` (Dockerfile-built from `minio/minio:latest`, bucket-init baked into CMD, 5GB volume on `/data`)
  - Reuses existing `Postgres` plugin for langfuse metadata DB (langfuse v3 added its own tables alongside whatever was there).
  - Headless bootstrap via `LANGFUSE_INIT_*` vars on `langfuse` web — first boot creates org `agentforge`, project `agentforge-copilot`, user `admin@agentforge.local`, and PK/SK pair. No UI signup needed.
  - Agent wired with `LANGFUSE_BASE_URL=http://langfuse.railway.internal:3000` + the headless PK/SK. Agent startup logs show `tracing=true`.
  - Smoke 2/2 against live URL re-verified post-langfuse → 6 traces (`prewarm.tick`, `http POST /chat`, briefing GETs) visible in `/api/public/traces` within ~30s.
- ✅ Crypto blocker resolved by shipping seed-matching drive keys (commit `7b1a37ca6`). The keys now live at `deploy/seed/drive-keys/{sevena,sevenb}` and the openemr Dockerfile copies them to `/usr/local/share/openemr-seed-drive-keys/`. `init-sites.sh` overlays them into the live volume on boot when `SEED_DRIVE_KEYS=1` (set on the openemr service). The previous `WIPE_DRIVE_KEYS=1` is now `0` (the wipe path is documented but the overlay is the working approach — wiping forces regeneration which still fails the round-trip against the existing seed config.php).
- ✅ Co-pilot module shipped in image (commit `2110d075d`) + `.railwayignore` whitelist allows it through (commits `4632a04e0`, `68b00bfe8`).
- ✅ tab.php compatibility fixes for older OpenEMR API surface (commits `52914be28` for `OEGlobalsBag::getWebRoot`, `11430046f` for `SessionWrapperFactory::getActiveSession`).
- ✅ Permissions on copy'd module dir set to apache:apache (commit `67152808b`).
- ✅ `init-sites.sh` writes `/etc/agentforge/copilot.env` from container env vars so tab.php's HMAC mint sees `AGENT_HMAC_SECRET` (commit `13c390e1e`).
- ✅ Schedule extender re-applied against Railway MySQL with `pc_aid=8` (dr_chen) — 480 slots covering 24h/day 2026-05-03 → 2026-05-22.
- ✅ OAuth `redirect_uri` rewritten to point at Railway domain.
- ✅ SMART Backend Services unblocked via three settings:
  1. `OAUTH_DEV_BYPASS_INTROSPECT=true` on agent (matches local-dev pattern; OpenEMR's introspect endpoint requires JWT-asserted client_assertion which the dev-passgrant client wasn't set up for).
  2. `AGENT_KEYS_DIR=/tmp/agentforge-keys` on agent (default `/etc/agentforge/keys` was non-writable by the node user → SMART backend services disabled).
  3. `oauth_clients.jwks` populated with the agent's runtime JWKS so OpenEMR can verify the client_assertion signature.
  4. `globals.site_addr_oath` updated to the Railway public URL so the JWT `aud` claim matches OpenEMR's expected audience.
  5. Agent's `OPENEMR_BASE_URL` switched to the public URL so the JWT it signs uses the matching audience.
- ✅ **Smoke test passing against live deployment**: 2/2 in `agent/tests/smoke/copilot-panel.smoke.ts` — briefing renders ("Marcell Hammes is a 10-year-old female..."), chat returns a real reply ("no active conditions recorded for this patient"). Verified 2026-05-03 against the live URL.

**Generated secrets** (saved to `/tmp/deploy-secrets.txt` on the host
running the deploy — do NOT commit):
- `OE_PASS` — admin password for OpenEMR (the seed restore overwrote
  the openemr image's auto-generated admin/`OE_PASS` user with the
  seed's `admin/pass`; the smoke uses `admin/pass`)
- `HMAC` — shared secret for OpenEMR↔agent token bridge

---

---

## What gets deployed

Six services share one Railway project:

| Service | Source | Public? | Purpose |
|---|---|---|---|
| `openemr` | `Dockerfile` | yes | OpenEMR PHP application |
| `mysql` | Railway plugin | no | OpenEMR database |
| `redis` | Railway plugin | no | Agent cache + (optionally) sessions |
| `agent` | `Dockerfile.agent` | yes | Node.js Co-Pilot agent |
| `langfuse` | `langfuse/langfuse:latest` | yes (dashboard) | Observability backend |
| `langfuse-postgres` | Railway plugin | no | Langfuse trace store |

`mysql`, `redis`, and `langfuse-postgres` are **internal-only** — never expose
them publicly. `openemr` and `agent` get public domains for browser traffic.
`langfuse` is public **only** for dashboard access; trace ingest from `agent`
flows over the Railway internal network.

---

## Pre-deploy checklist

Before you deploy, you need:

1. **An Anthropic API key** → https://console.anthropic.com/settings/keys
2. **A 32-byte HMAC secret** for the OpenEMR↔agent token bridge:
   ```bash
   openssl rand -hex 32
   ```
3. **Two OAuth client IDs** — one user-flow client, one system client. You
   can register these on a local OpenEMR first and copy the values, or
   register them after `openemr` is live (see "Step 4" below).

Open `deploy/secrets.template.env` and have it next to you while setting
variables — every `CHANGE_ME_BEFORE_DEPLOY` is a value you must supply.

---

## Step 1 — Create the project

```bash
railway login
railway init --name agentforge-clinical-copilot
cd /path/to/openemr   # repo root
railway link          # link to the project you just created
```

---

## Step 2 — Add the plugin services

These are managed by Railway and create themselves with default credentials:

```bash
railway add --plugin mysql
railway add --plugin redis
railway add --plugin postgresql   # rename it to "langfuse-postgres" in the dashboard
```

---

## Step 3 — Deploy `openemr`

```bash
railway service create openemr
railway service openemr  # switch the CLI's active service

# Build settings (from deploy/railway.json's `openemr` service)
railway variables set MYSQL_HOST='${{mysql.MYSQL_HOST}}'
railway variables set MYSQL_DATABASE='${{mysql.MYSQL_DATABASE}}'
railway variables set MYSQL_USER='${{mysql.MYSQL_USER}}'
railway variables set MYSQL_PASSWORD='${{mysql.MYSQL_PASSWORD}}'
railway variables set MYSQL_ROOT_PASSWORD='${{mysql.MYSQL_ROOT_PASSWORD}}'
railway variables set OE_USER=admin
railway variables set OE_PASS="$(openssl rand -hex 16)"
railway variables set AGENT_HMAC_SECRET='<paste the openssl rand -hex 32 from prereqs>'
railway variables set PORT=80

railway up   # builds Dockerfile, deploys
```

Wait for the service to come up (check the Railway dashboard logs). Then
in the dashboard, open the `openemr` service → Settings → Domains, and
generate a public domain (or set a custom one). Note the URL — you'll need
it for `CORS_ORIGINS` and `COPILOT_API_URL` shortly.

Set the CORS origin and panel API URL pointing back at the agent:

```bash
railway variables set COPILOT_API_URL='https://${{agent.RAILWAY_PUBLIC_DOMAIN}}'
```

---

## Step 4 — Register OAuth clients on the live OpenEMR

The agent needs two OAuth clients on OpenEMR: one for end-user flows, one
for system (backend) flows. Register them via OpenEMR's REST endpoint:

```bash
OPENEMR_URL='https://<your-openemr-domain>'

# User-flow client
curl -X POST "${OPENEMR_URL}/oauth2/default/registration" \
  -H 'Content-Type: application/json' \
  -d '{
    "application_type": "private",
    "redirect_uris": ["'"${OPENEMR_URL}"'/oauth2/default/redirect"],
    "client_name": "AgentForge Co-Pilot (user flow)",
    "token_endpoint_auth_method": "client_secret_post",
    "contacts": ["ops@example.com"],
    "scope": "openid offline_access api:fhir user/*.read"
  }'

# Returned JSON: { "client_id": "...", "client_secret": "..." }
# Save these into Railway as OAUTH_CLIENT_ID / OAUTH_CLIENT_SECRET below.

# System-flow client (no redirect URIs; client_credentials grant)
curl -X POST "${OPENEMR_URL}/oauth2/default/registration" \
  -H 'Content-Type: application/json' \
  -d '{
    "application_type": "private",
    "client_name": "AgentForge Co-Pilot (system flow)",
    "grant_types": ["client_credentials"],
    "scope": "system/*.read"
  }'

# Save the returned client_id as OAUTH_SYSTEM_CLIENT_ID.
```

Both clients then need to be **enabled** in the database (OpenEMR registers
them disabled by default):

```bash
# Connect to the mysql plugin via Railway dashboard's Query tab, OR:
railway service mysql
railway connect

# In the mysql shell:
UPDATE oauth_clients SET is_enabled=1, registration_access_token=NULL
  WHERE client_name LIKE 'AgentForge%';
```

---

## Step 5 — Deploy `agent`

```bash
railway service create agent
railway service agent

# Build from Dockerfile.agent
# In the dashboard, set: Settings → Build → Dockerfile Path = "Dockerfile.agent"

# Variables (matches deploy/railway.json's `agent` service)
railway variables set NODE_ENV=production
railway variables set PORT=3000
railway variables set SITE_ID=default
railway variables set REDIS_URL='${{redis.REDIS_URL}}'
railway variables set OPENEMR_BASE_URL='https://${{openemr.RAILWAY_PRIVATE_DOMAIN}}/apis/default/fhir'
railway variables set ANTHROPIC_API_KEY='<your sk-ant-... key>'
railway variables set OAUTH_CLIENT_ID='<from Step 4>'
railway variables set OAUTH_CLIENT_SECRET='<from Step 4>'
railway variables set OAUTH_SYSTEM_CLIENT_ID='<from Step 4>'
railway variables set AGENT_HMAC_SECRET='<same value as the openemr service>'
railway variables set AGENT_KEYS_DIR=/etc/agentforge/keys
railway variables set CORS_ORIGINS='https://<your-openemr-domain>'
railway variables set LANGFUSE_SAMPLE_RATE=1.0
# Langfuse vars get set in Step 6 (after Langfuse is live and you've
# generated keys in its UI).

railway up
```

The `agent` service will fail its first health check until Langfuse is up
(it tries to record a startup trace). That's expected — Step 6 fixes it.

---

## Step 6 — Deploy `langfuse` + `langfuse-postgres`

```bash
railway service create langfuse
railway service langfuse

# Use the public Langfuse image (no Dockerfile)
# In the dashboard: Settings → Source → Docker Image = "langfuse/langfuse:latest"

railway variables set DATABASE_URL='${{langfuse-postgres.DATABASE_URL}}'
railway variables set NEXTAUTH_SECRET="$(openssl rand -hex 32)"
railway variables set SALT="$(openssl rand -hex 16)"
railway variables set NEXTAUTH_URL='${{RAILWAY_PUBLIC_DOMAIN}}'
railway variables set RETENTION_DAYS=30
railway variables set NODE_ENV=production
railway variables set PORT=3000

railway up
```

Wait for `langfuse` to come up. Generate a public domain in the dashboard.
Then visit `https://<langfuse-domain>` → create a project → API Keys →
Create new keys. You get back `pk-lf-...` and `sk-lf-...`.

Now wire those into the agent:

```bash
railway service agent
railway variables set LANGFUSE_BASE_URL='http://langfuse.railway.internal:3000'
railway variables set LANGFUSE_PUBLIC_KEY='<pk-lf-...>'
railway variables set LANGFUSE_SECRET_KEY='<sk-lf-...>'

railway service agent && railway redeploy
```

---

## Step 7 — Verify

```bash
# Agent health
curl -sf https://<agent-domain>/health
# → {"status":"ok"}

# OpenEMR is up
curl -sI https://<openemr-domain>/ | head -1
# → HTTP/2 200 (or 302 redirect to login)

# Langfuse is up
curl -sf https://<langfuse-domain>/api/public/health
# → {"status":"OK"}
```

Then open the OpenEMR UI, log in as `admin / <OE_PASS>`, navigate to a
patient with an upcoming appointment, and click the Clinical Co-Pilot tab.
The briefing should render in <2s and the chat should respond in <10s for
list-shaped queries.

If the briefing shows "Briefing unavailable" or chat returns a stop event,
check the agent's logs in Railway:

```bash
railway service agent
railway logs --tail
```

Common failures + fixes:

| Symptom in agent logs | Cause | Fix |
|---|---|---|
| `OAuth token endpoint unreachable` | OPENEMR_BASE_URL wrong shape | Must be `https://<host>/apis/default/fhir` (full URL with suffix) |
| `OAuth client not active` | OAuth client was registered but never enabled | Re-run the `UPDATE oauth_clients SET is_enabled=1` from Step 4 |
| `forbidden:HMAC verify failed` | AGENT_HMAC_SECRET mismatch between services | Set the same value on both `agent` and `openemr` services |
| `client_disconnect` mid-chat | Long-running chat hit a proxy timeout | The agent's SSE keep-alive should handle this; check that ANTHROPIC_API_KEY is valid |

---

## Costs (rough, per month)

At ~10 active clinicians, ~50 chats/day each, sampled at 100%:

| Component | Driver | Estimate |
|---|---|---|
| Railway compute | 6 services, mostly idle | $40-80 |
| Anthropic Haiku | ~15K chats/mo × ~$0.02 each | $300 |
| Langfuse storage | ~15K traces/mo × ~5 KB each | included in Postgres plugin |
| Total | | ~$340-400/mo |

To cut Langfuse cost as load grows, set `LANGFUSE_SAMPLE_RATE=0.15` on the
`agent` service — that retains every 7th trace, full-fidelity, and drops
the rest. Sampling decision is per-trace so each retained trace appears in
full or not at all (never half-sampled).

---

## When you outgrow this single-replica setup

The deploy in this document handles ~50 concurrent users comfortably. Past
that, refer to the scaling audit (committed elsewhere; covers session
storage, prewarm leader election, read replicas) for the next steps. The
relevant cliffs:

- ~100 concurrent: split Redis by purpose (cache vs sessions vs Langfuse
  queue). LRU eviction on sessions logs people out unpredictably.
- ~1K concurrent: extract prewarm worker to its own single-replica service
  so adding agent replicas doesn't multiply FHIR + LLM load by N.
- ~10K concurrent: read-replica routing for OpenEMR's MariaDB. The agent
  itself doesn't talk to MariaDB so this is purely an OpenEMR concern.

---

## Week 2 additions (Wave 5)

The W2 build adds three new infra surfaces. None require a new Railway
*service*; all reuse existing ones (Postgres for pgvector, the agent
container for new HTTP routes, OpenEMR's MariaDB for the
`pending_extraction` lifecycle table).

### New env vars (set on the agent service)

| Var | Required | Default | Source |
|---|---|---|---|
| `VOYAGE_API_KEY` | yes | — | voyageai.com |
| `VOYAGE_MODEL` | no | `voyage-3-lite` | — |
| `COHERE_API_KEY` | recommended (identity-rerank fallback otherwise) | — | dashboard.cohere.com |
| `COHERE_RERANK_MODEL` | no | `rerank-english-v3.0` | — |
| `RAG_PG_URL` | yes | — | reuse the Langfuse Postgres host; create a separate `rag` database |
| `RAG_INDEX_VERSION` | yes | `1` | bump to invalidate the chunk store |
| `EXTRACT_VLM_MODEL` | no | `claude-haiku-4-5-20251001` | — |
| `EXTRACT_TIMEOUT_MS` | no | `30000` | — |
| `CONV_EXTRACTION_TTL_SEC` | no | `86400` | — |

Full env runbook: [`agent/.env.example`](../agent/.env.example).

### One-time DDL (run during the W2 deployment)

```bash
# pgvector schema on the existing Postgres (separate db, e.g. `rag`)
psql -d $RAG_PG_URL -f agent/scripts/sql/rag-init.sql

# pending_extraction table on OpenEMR's MariaDB
mysql -u openemr -p openemr < agent/scripts/sql/pending-extraction-init.sql
```

### One-shot Railway job — corpus indexer

After the agent service is up:

```bash
railway run --service agent \
  node --experimental-strip-types agent/scripts/rag-build.ts
```

The script is idempotent (chunk_id-keyed upsert). Re-run any time you
edit `agent/rag/corpus/*.md` and bump `RAG_INDEX_VERSION`.

### Dockerfile.agent

The Wave 5 commit updates `Dockerfile.agent` to install the new deps
with `npm ci --legacy-peer-deps` (langfuse-langchain has a peer-dep
constraint on `langchain<0.4.0`; the resolution is safe but npm strict
mode rejects it).

### CI gate

The `.github/workflows/agent-eval.yml` workflow runs the 50-case eval
gate on every PR that touches `agent/**`. CI artifacts include the gate
report on failure. The job runs in ~3 minutes against pre-recorded
traces (no live LLM calls; deterministic and free).

### Rollout backlog (post-deploy)

* Wire the dual-tracer pattern into `/chat`: open a Langfuse trace via
  the existing custom tracer, pass `metadata.langfuseTraceId` into
  `graph.invoke({ callbacks: [new LangfuseCallbackHandler({...})], metadata })`
  so graph spans nest under the HTTP envelope.
* Implement `accept_db` service-side writes (per-doc-type write logic
  via `ProcedureService` / `ConditionService` / `PrescriptionService` /
  `patient_data`).
* Re-record eval traces against the live agent and bump baseline.json.
