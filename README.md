# AgentForge Clinical Co-Pilot — OpenEMR Fork

A fork of [OpenEMR](https://www.open-emr.org) that adds an **AI clinical
co-pilot** as a first-class tab inside the EHR, plus a self-hosted
[Langfuse](https://langfuse.com/) observability stack so every LLM call is
traceable and PHI-scrubbed.

**Live demo:** [openemr-production-2bd3.up.railway.app](https://openemr-production-2bd3.up.railway.app)
(login `admin` / `pass`; Co-Pilot tab is in the **Misc** menu).
Deployment walkthrough: [`deploy/RAILWAY.md`](deploy/RAILWAY.md).

This README covers **only** the AgentForge additions. For installing OpenEMR
itself (Composer setup, the web installer, production deployment, contributor
guidelines, code style, etc.) see [README_OG.md](README_OG.md).

---

## What this fork adds on top of OpenEMR

| Component | Where | What it does |
|---|---|---|
| **Clinical Co-Pilot tab** | `interface/modules/custom_modules/oe-module-clinical-copilot/` | Misc-menu entry that opens a chat panel scoped to the active patient. Grounded answers with citations to FHIR resources. |
| **Agent service** (`agent/`) | Node + TypeScript microservice on `:3000` | Orchestrator + tool layer + cache. Speaks SSE to the panel, FHIR R4 to OpenEMR, Anthropic Messages to Claude. |
| **Langfuse stack** (`deploy/langfuse/`) | 6 containers (web, worker, postgres, clickhouse, redis, minio) on `:3001` | Captures every chat turn, generation, tool call, and eval score. PHI is scrubbed before export. |
| **Trivial-deploy installer** (`deploy/install-local.sh`) | One bash script | Brings up everything from a fresh clone in ~10 minutes. |

Everything runs locally on `127.0.0.1` only — no cloud dependency, no
public ports.

---

## Prerequisites

- **Linux, macOS, or WSL2** (native Windows support is deferred — see open
  questions in the PRD)
- **Docker** with the Compose v2 plugin (`docker compose ...`, not
  `docker-compose`). Docker daemon must be running.
- **Node.js 20+** with `npm` (the agent service runs on the host, not in a
  container, for fast dev-loop iteration)
- **Bash 4+** (`/bin/bash`)
- **`sudo` access** — the installer writes `/etc/agentforge/copilot.env` (mode
  600, root-owned)
- **Free TCP ports:** 3000 (agent), 3001 (Langfuse), 6379 (agent Redis), 8300
  (OpenEMR HTTP), 9300 (OpenEMR HTTPS)
- **An Anthropic API key** (`sk-ant-...`) — you can get one from
  console.anthropic.com. If you don't have one, the installer accepts
  `--use-cc-proxy` to route through a local Claude Code proxy, but tool-using
  chat turns will return `501 not_supported` in that mode.

---

## Quick start

```bash
git clone <this-repo-url>
cd openemr
bash deploy/install-local.sh --api-key=sk-ant-YOUR_REAL_KEY
```

Wait ~3 minutes the first time (most of it is `docker pull`). On a warm cache,
re-runs complete in 25-30 seconds.

When the script finishes, it prints a summary block:

```
══════════════════════════════════════════════
  AgentForge Co-Pilot — Local Stack Ready
══════════════════════════════════════════════

OpenEMR:    http://localhost:8300/   (admin / pass)
Co-Pilot:   Click "Clinical Co-Pilot" in Misc menu
Langfuse:   http://localhost:3001/   (admin@local.host / password)
            (Click "Langfuse Observability" in Misc menu)

Agent svc:  http://localhost:3000/health
Logs:       (commands listed)
══════════════════════════════════════════════
```

Open `http://localhost:8300/`, sign in, and click **Misc → Clinical Co-Pilot**.

### Updating an existing install

If you've installed before and `install-local.sh` has since added new
environment variables (e.g. `LANGFUSE_SAMPLE_RATE`), top up the env file
without re-running the full installer:

```bash
bash deploy/refresh-env.sh
# then bounce the agent so it picks up the new values
```

`refresh-env.sh` only **adds missing keys** — your existing values and
secrets are preserved.

### Deploying to Railway

The local installer is for development. For a hosted deployment on
[Railway.app](https://railway.app), follow [`deploy/RAILWAY.md`](deploy/RAILWAY.md)
— a step-by-step walkthrough that brings up all six services (OpenEMR,
MySQL, Redis, agent, Langfuse, Postgres) with the right env wiring.

---

## What `install-local.sh` actually does

The installer is idempotent — every step detects existing state, so re-runs are
safe. Steps in order:

1. **Preflight** — verify Docker + Compose, check that ports 8300/9300/3000/
   3001/6379 are free, confirm we're inside a git repo.
2. **OpenEMR Docker stack** — `cd docker/development-easy && docker compose up
   --detach --wait`. Brings up OpenEMR + MariaDB + phpMyAdmin + Selenium +
   CouchDB + OpenLDAP + Mailpit (~7 containers).
3. **Seed data** — restore 33 deterministic Synthea patients via
   `deploy/seed/restore.sh`. Also registers the Clinical Co-Pilot custom module
   in the `modules` table (the seed dump captures only upstream OpenEMR's
   modules, so this row is added separately).
4. **Agent Redis** — start a single `redis:7-alpine` container on
   `127.0.0.1:6379` for the agent's bundle cache + conversation store.
5. **Langfuse stack** (skip with `--without-langfuse`) — bring up `deploy/
   langfuse/docker-compose.yml`. Six services with headless bootstrap via
   `LANGFUSE_INIT_*` env vars; admin user is `admin@local.host` / `password`.
6. **OAuth client** — provision an OpenEMR `oauth_clients` row for the agent's
   SMART Backend Services system-token mints (JWT-asserted client_credentials),
   plus a separate user-flow client. Idempotent via `ON DUPLICATE KEY UPDATE`.
   The agent generates its own RSA keypair; the public JWKS is exposed at
   `agent:3000/.well-known/jwks.json` and registered against the system client.
7. **`/etc/agentforge/copilot.env`** — write the agent's runtime env (OAuth
   creds + Anthropic API key + HMAC bridge secret + Langfuse keys). Mode 600,
   root-owned. Also `docker cp`'d into the OpenEMR container so `tab.php` can
   read it for the per-user JWT mint that bridges OpenEMR session → agent.
8. **Agent build + start** — `npm install` + typecheck + launch via
   `nohup node --experimental-strip-types src/main.ts &`. PID written to
   `/tmp/agent.pid`, logs to `/tmp/agent.log`.
9. **Health checks** — wait for `http://localhost:3000/health` (200 OK) before
   the summary block.

---

## Useful flags

```bash
# Use the local Claude Code proxy instead of a real API key.
# Single-shot replies work; tool-using turns return 501.
bash deploy/install-local.sh --use-cc-proxy

# Skip Langfuse (agent runs with NoOpTracer; saves 4 containers + ~2 GB RAM).
bash deploy/install-local.sh --api-key=sk-ant-... --without-langfuse

# Tear down everything.
bash deploy/uninstall-local.sh

# Tear down containers but keep data volumes (faster reinstall).
bash deploy/uninstall-local.sh --keep-data
```

---

## Where to look when something is wrong

| Where | What you'll see |
|---|---|
| `tail -f /tmp/agent.log` | Agent service: chat turns, tool calls, cache hits/misses, ACL denials, LLM errors. JSON-per-line via Pino. |
| `docker compose -f docker/development-easy/docker-compose.yml logs -f openemr` | OpenEMR PHP errors + Apache access log |
| `docker exec development-easy-openemr-1 tail -f /var/log/apache2/error.log` | More direct view of OpenEMR's PHP error log |
| `docker compose -f deploy/langfuse/docker-compose.yml logs -f` | Langfuse stack — schema migrations on first boot, trace ingestion, queue worker |
| `docker exec development-easy-openemr-1 tail -f /tmp/copilot-tab.log` | Per-request log from `tab.php` (one line per fetch from the panel) |
| `tail -f /tmp/cc-proxy.log` | Only relevant when running with `--use-cc-proxy`; shows Claude Code subprocess output |

To open a Langfuse trace: sign in at `http://localhost:3001` (admin@local.host
/ password), select the `agentforge-copilot` project → **Tracing** → **Traces**.
Each chat turn appears as a trace within ~5 seconds of completing.

---

## Day-2 operations

```bash
# Restart just the agent (e.g. after editing agent/src/...)
pkill -f "node --experimental-strip-types --no-warnings src/main.ts"
bash deploy/install-local.sh --api-key=sk-ant-...   # idempotent, ~25s

# Run the full eval suite (hermetic, no Anthropic key needed):
cd agent && npm run eval:all

# Run a specific eval:
cd agent && npm run eval:trace-shape   # Verifies Langfuse trace structure + PHI scrubber

# Inspect the seeded OAuth client:
docker exec development-easy-mysql-1 mariadb -uroot -proot openemr -e \
  "SELECT client_id, client_name, is_enabled FROM oauth_clients WHERE client_name LIKE 'AgentForge%';"

# Re-seed the database from scratch:
bash deploy/uninstall-local.sh && bash deploy/install-local.sh --api-key=sk-ant-...
```

---

## Architecture at a glance

```
┌─────────────────────────────────────────────────────┐
│  Browser                                            │
│  http://localhost:8300/  (OpenEMR clinician UI)     │
│   └── Misc → Clinical Co-Pilot                      │
│        └── iframe → tab.php → panel.html + panel.js │
└──────────────┬──────────────────────────────────────┘
               │  POST /chat (SSE), Authorization: Bearer <HMAC-JWT>
               ▼
┌─────────────────────────────────────────────────────┐
│  Agent service  (node, port 3000)                   │
│   • Auth: HMAC JWT verify (PHP↔agent shared secret) │
│   • Orchestrator: tool-using loop, Option B SFA     │
│     enforcement (force submit_final_answer +        │
│     1 revision round + hard refusal on skip)        │
│   • Verifier: 3-class dispatcher (A literal /       │
│     B semantic LLM judge / C dose rules);           │
│     Class B batched into 1 judge call per chat      │
│   • Cache: Redis L1 bundle + L2 summary, prewarmed  │
│   • Tracer: Langfuse SDK with per-trace sampling    │
└──────┬───────────────────────────┬──────────────────┘
       │ FHIR R4 + system token    │ Trace + generations
       ▼                           ▼
┌──────────────────┐       ┌────────────────────────┐
│  OpenEMR         │       │  Langfuse v3 stack     │
│  :8300 / :9300   │       │  :3001                 │
│  + MariaDB       │       │  + postgres + clickhouse│
└──────────────────┘       │  + redis + minio       │
                           │  + worker              │
                           └────────────────────────┘
```

For the full design — subsystem boundaries, eval cases, security model, the
verification story, the observability/PHI scrubber — see [`ARCHITECTURE.md`](ARCHITECTURE.md),
[`AUDIT.md`](AUDIT.md), [`USERS.md`](USERS.md), [`COSTS.md`](COSTS.md), and
[`PRD.md`](PRD.md).

---

## Credits

OpenEMR is a registered trademark of OEMR. AgentForge is an unaffiliated fork
adding the AI co-pilot layer; the upstream OpenEMR codebase remains licensed
under GPL v3.
