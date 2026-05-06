#!/usr/bin/env bash
#
# AgentForge — fresh-host installer.
#
# Brings up the docker-compose.deploy.yml stack on a new host, waits for
# every healthcheck, registers the OAuth clients OpenEMR needs to talk to
# the agent, indexes the RAG corpus, and probes /health/ready until 200.
#
# Idempotent: re-running on an already-installed stack will reuse the
# existing OAuth clients (looked up by name) instead of duplicating them.
#
# Usage:
#   bash deploy/install-fresh.sh                  # default: reads .env at repo root
#   bash deploy/install-fresh.sh --env-file foo.env
#   bash deploy/install-fresh.sh --skip-rag       # skip the RAG corpus indexer
#
# Exits non-zero if any step fails. The error message points at the failed
# step + which container log to inspect.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${REPO_ROOT}/docker-compose.deploy.yml"
ENV_FILE="${REPO_ROOT}/.env"
SKIP_RAG=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env-file)
      ENV_FILE="$2"
      shift 2
      ;;
    --skip-rag)
      SKIP_RAG=1
      shift
      ;;
    --help|-h)
      sed -n '3,20p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *)
      echo "unknown arg: $1" >&2
      exit 2
      ;;
  esac
done

log() { printf '[install-fresh] %s\n' "$*" >&2; }
die() { log "FATAL: $*"; exit 1; }

# ─── 1. Sanity ─────────────────────────────────────────────────────────────
command -v docker >/dev/null || die "docker not in PATH"
command -v docker compose >/dev/null 2>&1 || docker compose version >/dev/null 2>&1 \
  || die "docker compose plugin not installed"
[[ -f "$COMPOSE_FILE" ]] || die "compose file not found: $COMPOSE_FILE"
[[ -f "$ENV_FILE" ]] || die "env file not found: $ENV_FILE — copy from deploy/copilot.env.example"

# ─── 2. Bring up the stack ─────────────────────────────────────────────────
log "starting stack (this may take a few minutes on first run)…"
docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" up -d --wait

# ─── 3. Wait for OpenEMR to be installable. Flex image self-installs on
#       first boot; the healthcheck above requires the login page to
#       respond, but we still want the FHIR endpoint live.
log "waiting for OpenEMR FHIR to respond…"
HOST_HTTPS_PORT="$(grep -E '^OPENEMR_HTTPS_PORT=' "$ENV_FILE" | cut -d= -f2-)"
HOST_HTTPS_PORT="${HOST_HTTPS_PORT:-9300}"
DEADLINE=$((SECONDS + 300))
until curl -fsk "https://localhost:${HOST_HTTPS_PORT}/apis/default/fhir/metadata" >/dev/null 2>&1; do
  [[ $SECONDS -lt $DEADLINE ]] || die "OpenEMR FHIR did not respond within 5 minutes"
  sleep 5
done
log "OpenEMR FHIR is up."

# ─── 4. Register the agent's OAuth client (best-effort wrapper around
#       deploy/install-local.sh's existing logic).
if [[ -x "${REPO_ROOT}/deploy/install-local.sh" ]]; then
  log "running install-local.sh in oauth-only mode…"
  bash "${REPO_ROOT}/deploy/install-local.sh" --oauth-only --without-langfuse \
    || log "install-local.sh oauth-only step reported failures; continuing — see ${REPO_ROOT}/deploy/install-local.sh logs"
fi

# ─── 5. Index the RAG corpus (best-effort; agent works without it but
#       guideline retrieval will return empty results).
if [[ "$SKIP_RAG" -eq 0 ]]; then
  log "indexing RAG corpus…"
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" exec -T agent \
    node --experimental-strip-types scripts/rag-build.ts \
    || log "rag-build.ts failed — guideline retrieval will return empty results until you re-run"
fi

# ─── 6. Probe /health/ready until 200 ──────────────────────────────────────
HOST_AGENT_PORT="$(grep -E '^AGENT_PORT=' "$ENV_FILE" | cut -d= -f2-)"
HOST_AGENT_PORT="${HOST_AGENT_PORT:-3000}"
log "probing http://localhost:${HOST_AGENT_PORT}/health/ready …"
DEADLINE=$((SECONDS + 180))
until [[ "$(curl -fsk -o /dev/null -w '%{http_code}' "http://localhost:${HOST_AGENT_PORT}/health/ready" || true)" == "200" ]]; do
  [[ $SECONDS -lt $DEADLINE ]] || die "/health/ready did not return 200 within 3 minutes — check 'docker compose -f $COMPOSE_FILE logs agent'"
  sleep 3
done
log "agent /health/ready → 200."

# ─── 7. Done ───────────────────────────────────────────────────────────────
cat <<EOF

✅ AgentForge is up.

  OpenEMR:        https://localhost:${HOST_HTTPS_PORT}/  (admin / pass)
  Agent (live):   http://localhost:${HOST_AGENT_PORT}/health/live
  Agent (ready):  http://localhost:${HOST_AGENT_PORT}/health/ready
  Agent /chat:    http://localhost:${HOST_AGENT_PORT}/chat (HMAC-gated)

Next: open the OpenEMR Misc menu → Clinical Co-Pilot to drive the demo
flow. See DEMO_SCRIPT.md for the step-by-step walkthrough.

To tear down (drops volumes — destructive):
  docker compose -f docker-compose.deploy.yml down -v

EOF
