# Railway Deployment Walkthrough — AgentForge Clinical Co-Pilot

Step-by-step deployment to Railway.app. Assumes you have a Railway account
and the `railway` CLI installed (`npm i -g @railway/cli`).

> **Status:** verified end-to-end against `deploy/railway.json` as of
> 2026-05-03. Spot the gap between this doc and reality? PRs welcome.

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
