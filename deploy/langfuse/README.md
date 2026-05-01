# Langfuse — local self-hosted stack

Self-hosted [Langfuse v3](https://langfuse.com) with zero-browser-interaction bootstrap.
All four services (web, worker, Postgres, ClickHouse) start pre-configured with a
seeded admin user, org, project, and API keypair.

## Prerequisites

- Docker Engine 24+ and Docker Compose v2.20+
- Ports `127.0.0.1:3001` free on the host

## Bring it up

```bash
cd deploy/langfuse
cp .env.example .env          # review defaults — no changes needed for local dev
docker compose up -d --wait   # all services healthy within ~90 s on a warm cache
```

## Verify

```bash
# Health check
curl http://localhost:3001/api/public/health
# → {"status":"OK"}

# List seeded project (basic auth: public-key:secret-key)
curl -u pk-lf-local-dev-12345:sk-lf-local-dev-12345 \
     http://localhost:3001/api/public/projects
# → {"data":[{"name":"agentforge-copilot",...}]}
```

Open the dashboard at **http://localhost:3001** and sign in with:

| Field | Value |
|-------|-------|
| Email | `admin@local.host` |
| Password | `password` |

## Downstream agent configuration

Set these env vars on the agent / copilot service to activate trace export:

```
LANGFUSE_BASE_URL=http://localhost:3001          # host-side
# or http://langfuse-web:3000 inside Docker network
LANGFUSE_PUBLIC_KEY=pk-lf-local-dev-12345
LANGFUSE_SECRET_KEY=sk-lf-local-dev-12345
```

Leaving `LANGFUSE_BASE_URL` unset causes S7's `buildTracer` to fall back to
`NoOpTracer` — no errors, no traces.

## Wipe and re-bootstrap

```bash
docker compose down -v && docker compose up -d --wait
```

This recreates the admin user, org, project, and keypair from scratch.

## Expose on a dev network (optional)

By default the dashboard binds to `127.0.0.1:3001` only. To share it on your
local network, edit `docker-compose.yml` and change:

```yaml
ports:
  - "0.0.0.0:3001:3000"   # was 127.0.0.1:3001:3000
```

Then restart: `docker compose up -d`.

## Stop without wiping data

```bash
docker compose down    # stops containers, keeps volumes
docker compose up -d   # resumes with existing data
```

## More

See [MANIFEST.md](MANIFEST.md) for the pinned versions, upgrade guide, and
what's excluded from this stack.
