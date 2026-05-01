# Langfuse Stack — MANIFEST

## Pinned version: Langfuse v3

**Images:**
| Service | Image | Tag |
|---------|-------|-----|
| langfuse-web | `langfuse/langfuse` | `3` (tracks latest 3.x patch) |
| langfuse-worker | `langfuse/langfuse-worker` | `3` (tracks latest 3.x patch) |
| langfuse-postgres | `postgres` | `16-alpine` |
| clickhouse | `clickhouse/clickhouse-server` | `24.3-alpine` |

### Why v3?

Langfuse v3 is the current stable major. Key reasons for choosing it:

- **ClickHouse as the trace store** — v3 moves traces out of Postgres and into ClickHouse, enabling sub-second queries over millions of traces without Postgres growth pressure.
- **`langfuse-worker` service** — decouples async ingestion from the web API; the HTTP endpoint returns 202 immediately and the worker processes batches in the background.
- **`LANGFUSE_INIT_*` headless bootstrap** — available since v3.4; allows zero-browser-interaction seeding of an admin user, org, project, and API keypair on first boot.
- **Future-proof for Wave 5** — v3's multi-tenancy model aligns with the deferred SSO / retention-policy hardening planned in Wave 5.

Pinning to a major (`3`) rather than a digest deliberately tracks security patches within the v3 line. For a production freeze, pin to a specific digest and document it here.

---

## What's included

- `langfuse-web` — Dashboard UI + `/api/public/*` collector endpoint (port 3001 on loopback).
- `langfuse-worker` — Background ingestion worker; no public port.
- `langfuse-postgres` — Metadata store for projects, users, evaluations, datasets.
- `clickhouse` — Trace and observation store.
- Headless bootstrap via `LANGFUSE_INIT_*` env vars (org `local-dev`, project `agentforge-copilot`, keypair `pk-lf-local-dev-12345` / `sk-lf-local-dev-12345`, admin `admin@local.host` / `password`).

## What's excluded (deferred to Wave 5)

- SSO / SAML / OIDC integration.
- Data retention policies and ClickHouse TTL tuning.
- Custom CA / TLS termination inside the stack.
- Multi-tenant isolation beyond the single seeded org.
- Cloud-Langfuse compatibility shim.

---

## Wipe and re-bootstrap

This fully tears down all data and recreates a fresh identical state:

```bash
cd deploy/langfuse
docker compose down -v          # removes containers AND named volumes
docker compose up -d --wait     # fresh boot; LANGFUSE_INIT_* re-seeds everything
```

Verify the admin user exists after re-bootstrap:

```bash
curl -s -X POST http://localhost:3001/api/auth/callback/credentials \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@local.host","password":"password","redirect":false,"callbackUrl":"http://localhost:3001","json":true}' \
  | python3 -m json.tool
# Expect: {"url": "http://localhost:3001", ...}  (no "error" key)
```

Verify the seeded project keypair:

```bash
curl -s -u pk-lf-local-dev-12345:sk-lf-local-dev-12345 \
  http://localhost:3001/api/public/projects \
  | python3 -m json.tool
# Expect: {"data": [{"name": "agentforge-copilot", ...}]}
```

---

## Upgrading across major versions (v3 → v4+)

1. Read the official Langfuse migration guide for the target major.
2. **Back up Postgres and ClickHouse volumes** before upgrading.
3. Update the image tags in `docker-compose.yml` (and this MANIFEST).
4. Run `docker compose pull && docker compose up -d --wait`.
5. Check `/api/public/health` and re-run the probe scripts in `deploy/langfuse/probes/`.
6. Update `LANGFUSE_INIT_*` env var names if the new major renames them (check release notes).

---

## Network topology

All four services join the `langfuse` named Docker network. Other compose stacks (e.g. the agent service) can reach Langfuse's collector API by hostname:

```
http://langfuse-web:3000/api/public/...
```

Set `LANGFUSE_BASE_URL=http://langfuse-web:3000` on the agent service when running inside the same Docker network. Use `http://localhost:3001` for host-side scripts and probes.

---

## Secrets note

`NEXTAUTH_SECRET`, `SALT`, and `ENCRYPTION_KEY` in `.env.example` are placeholder strings. The S15 one-shot installer regenerates them with `openssl rand -hex 32` on first run. **Never commit a `.env` file with real secrets.**
