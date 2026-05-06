# AgentForge — Docker-Compose Deployment

_Last refreshed: 2026-05-05._

This guide brings up the full AgentForge Clinical Co-Pilot stack
(OpenEMR + MariaDB + Redis + Postgres/pgvector + Agent) on a fresh
host using `docker-compose.deploy.yml`. Single-command bootstrap,
real images, no source-tree mounts — the same compose file works on
a developer laptop, an EC2 box, or any docker-host VM.

For the **Railway-hosted** deployment path see `DEPLOYMENT.md`.
For local dev against a live source tree, use
`docker/development-easy/docker-compose.yml` and
`deploy/install-local.sh`.

---

## TL;DR

```bash
# 1. Clone + cd
git clone <repo-url> agentforge && cd agentforge

# 2. Populate .env from the template + fill in real secrets
cp deploy/copilot.env.example .env
$EDITOR .env  # set ANTHROPIC_API_KEY, AGENT_HMAC_SECRET, OAUTH_*

# 3. One-touch install
bash deploy/install-fresh.sh

# 4. /health/ready → 200 means traffic-ready
curl -fsS http://localhost:3000/health/ready
# {"status":"ready", "checks":{"redis":"ok","systemToken":"ok"}}

# 5. Open the demo
xdg-open https://localhost:9300/   # admin / pass
```

`install-fresh.sh` calls `docker compose up --wait`, runs the OAuth
client registration step, indexes the RAG corpus, and polls
`/health/ready` until 200. Any failure prints the failed step + which
container log to inspect. Re-running is idempotent.

---

## What gets brought up

| Service | Image | Port | Purpose |
|---|---|---|---|
| `mariadb` | `mariadb:11.8.6` | n/a (internal) | OpenEMR application DB |
| `openemr` | `openemr/openemr:flex` | 8300, 9300 | EHR + FHIR API |
| `redis` | `redis:7-alpine` | n/a (internal) | bundle / summary / accept-for-conversation cache |
| `postgres` | `pgvector/pgvector:pg16` | n/a (internal) | RAG chunk store + Langfuse (when enabled) |
| `agent` | built from `Dockerfile.agent` | 3000 | the AgentForge HTTP API |

All services live on a private compose network; only OpenEMR (8300/9300)
and the agent (3000) are exposed to the host. Redis, Postgres, and MariaDB
are reachable only from inside the network — no host-side ports.

---

## Required env vars

Copy `deploy/copilot.env.example` to `.env` at the repo root. Minimum:

| Var | What |
|---|---|
| `AGENT_HMAC_SECRET` | Shared secret between OpenEMR's `tab.php` and the agent. Generate: `openssl rand -base64 64`. |
| `ANTHROPIC_API_KEY` | The agent's Anthropic key. `sk-ant-…`. |

Recommended (for the full demo):

| Var | What |
|---|---|
| `VOYAGE_API_KEY` | Embedding provider for the RAG retriever. |
| `COHERE_API_KEY` | Reranker for the RAG retriever (falls back to identity rerank if unset). |
| `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`, `OAUTH_SYSTEM_CLIENT_ID` | Populated by `install-fresh.sh` after first OpenEMR boot. |
| `LANGFUSE_BASE_URL`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | Optional. Without these the agent runs with the NoOp tracer (no observability). |

The full env reference (every var the agent reads) lives in
`agent/.env.example`. The boot-time guard `refuseProdWithMocks` (T4)
rejects the stack from starting if `AGENT_DEPLOYMENT=prod` (default
in this compose file) is paired with any test-shaped env var
(`EXTRACT_PROVIDER=stub`, `REDIS_USE_MOCK=1`,
`EXTRACT_TEST_OVERRIDE=allow`, `RAG_USE_MOCK=1`, or any
`*=placeholder-for-tests`).

---

## Health endpoints

| Endpoint | Returns | When to use |
|---|---|---|
| `GET /health/live` | 200 always (just proves the process is alive) | Liveness probes (k8s, Railway). Never causes a restart cascade on dependency hiccups. |
| `GET /health/ready` | 200 only when Redis pings + a system OAuth token mints | Readiness probes / load-balancer ready gates / install-fresh's success signal. |
| `GET /health` | 200 always (alias for `/health/live`) | Back-compat. |
| `GET /ready` | Same as `/health/ready` | Back-compat. |

`install-fresh.sh` waits on `/health/ready`. `docker compose --wait`
plus the per-service healthchecks waits on `/health/live`. The
distinction matters: `/health/live` returns 200 within a second of
the process starting, before Redis is even probed; `/health/ready`
flips to 200 only once dependencies are wired.

---

## Cold-start time

Typical cold start (no images cached):

| Step | Wall-clock |
|---|---|
| `docker compose pull` | ~60s (depends on bandwidth) |
| MariaDB first-boot init | ~30s |
| OpenEMR Flex install (creates DB schema) | ~120s |
| Agent build + start | ~30s |
| RAG corpus index | ~20s |
| `/health/ready` → 200 | **+0–5s** after the above |
| **Total** | **~3–4 minutes** |

Re-runs against existing volumes are <30s.

---

## Teardown

Non-destructive (keeps volumes; restart later picks up where you left off):

```bash
docker compose -f docker-compose.deploy.yml down
```

Destructive (drops MariaDB / Redis / Postgres data; OpenEMR config is gone):

```bash
docker compose -f docker-compose.deploy.yml down -v
```

To re-up after a destructive teardown, `bash deploy/install-fresh.sh`
again — it's idempotent and rebuilds from a clean slate.

---

## Smoke verification (post-install)

```bash
# Agent process up
curl -fsS http://localhost:3000/health/live    # 200, "ok"

# Dependencies wired
curl -fsS http://localhost:3000/health/ready   # 200, "ready"

# OpenEMR responds
curl -fsk https://localhost:9300/apis/default/fhir/metadata | head -c 200

# Eval gate (run from agent/ — proves the agent's eval suite still
# passes against the deploy stack).
cd agent && npm run eval:gate
```

The case-study HARD-GATE drill (introduce a one-line regression →
confirm the eval gate exits 1) is documented in
`README-week2.md` §"Hard-gate dry-run".

---

## Production hardening (deferred)

- TLS termination — currently OpenEMR self-signs. For real prod, put
  Caddy / Traefik / Nginx in front of port 9300 and 3000.
- Backup — MariaDB + Redis volumes are not snapshotted by this compose
  file. Wire a backup sidecar (e.g., `barman` for Postgres,
  `mariabackup` for MariaDB) per your hosting provider's pattern.
- Secret management — `.env` is fine for a demo, not for production.
  Use Docker secrets / your platform's secret store.
- Image pinning — pin every `image:` line by digest before promoting
  to prod. `mariadb:11.8.6` and `redis:7-alpine` are mutable tags.

These are tracked in `deploy/CHECKLIST.md` (the existing dev-side
checklist also covers them).
