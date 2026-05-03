#!/usr/bin/env bash
# deploy/uninstall-local.sh — Tear down all AgentForge local stack containers + volumes
#
# Usage:
#   bash deploy/uninstall-local.sh
#   bash deploy/uninstall-local.sh --keep-data
#
# Flags:
#   --keep-data   Preserve docker volumes for OpenEMR (mariadb) and Langfuse
#                 (postgres + clickhouse). Containers are still stopped/removed.
#   -h, --help    Print this help and exit

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

KEEP_DATA=false

AGENTFORGE_ENV_FILE="/etc/agentforge/copilot.env"
OPENEMR_COMPOSE_DIR="${REPO_ROOT}/docker/development-easy"
LANGFUSE_COMPOSE_DIR="${REPO_ROOT}/deploy/langfuse"
LOCAL_SECRETS_FILE="${REPO_ROOT}/deploy/.local-secrets.env"

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
info()  { echo "[uninstall] INFO:  $*"; }
warn()  { echo "[uninstall] WARN:  $*" >&2; }
error() { echo "[uninstall] ERROR: $*" >&2; }

die() {
    error "$*"
    exit 1
}

usage() {
    cat <<'EOF'
Usage: bash deploy/uninstall-local.sh [OPTIONS]

Options:
  --keep-data   Preserve docker volumes (OpenEMR DB, Langfuse DB/Clickhouse)
  -h, --help    Print this help and exit
EOF
}

# ---------------------------------------------------------------------------
# Parse flags
# ---------------------------------------------------------------------------
for arg in "$@"; do
    case "${arg}" in
        --keep-data)
            KEEP_DATA=true
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            die "Unknown flag: ${arg}. Run with -h for help."
            ;;
    esac
done

# ---------------------------------------------------------------------------
# Step 1 — Stop agent process
# ---------------------------------------------------------------------------
info "=== Step 1: Stopping agent service ==="

if [[ -f /tmp/agent.pid ]]; then
    AGENT_PID=$(cat /tmp/agent.pid)
    if kill -0 "${AGENT_PID}" 2>/dev/null; then
        info "Killing agent process (PID ${AGENT_PID})..."
        kill "${AGENT_PID}" || true
        sleep 1
    else
        info "Agent PID ${AGENT_PID} is not running."
    fi
    rm -f /tmp/agent.pid
fi

# Belt-and-suspenders: kill any stray node dist/main.js processes
if pgrep -f "node dist/main.js" >/dev/null 2>&1; then
    info "Killing stray 'node dist/main.js' processes..."
    pkill -f "node dist/main.js" || true
fi

info "Agent service stopped."

# ---------------------------------------------------------------------------
# Step 2 — Stop + remove Redis container
# ---------------------------------------------------------------------------
info "=== Step 2: Removing Redis container ==="

if docker ps -a --format '{{.Names}}' | grep -q "^agent-redis$"; then
    docker stop agent-redis 2>/dev/null || true
    docker rm agent-redis 2>/dev/null || true
    info "Container 'agent-redis' removed."
else
    info "Container 'agent-redis' not found — skipping."
fi

# ---------------------------------------------------------------------------
# Step 3 — Tear down Langfuse
# ---------------------------------------------------------------------------
info "=== Step 3: Tearing down Langfuse ==="

if [[ -f "${LANGFUSE_COMPOSE_DIR}/docker-compose.yml" ]]; then
    if [[ "${KEEP_DATA}" == "true" ]]; then
        info "--keep-data: stopping Langfuse containers (volumes preserved)."
        docker compose -f "${LANGFUSE_COMPOSE_DIR}/docker-compose.yml" down \
            2>/dev/null || true
    else
        info "Removing Langfuse containers and volumes..."
        docker compose -f "${LANGFUSE_COMPOSE_DIR}/docker-compose.yml" down --volumes \
            2>/dev/null || true
    fi
    info "Langfuse stack removed."
else
    info "Langfuse compose file not found at ${LANGFUSE_COMPOSE_DIR}/docker-compose.yml — skipping."
fi

# ---------------------------------------------------------------------------
# Step 4 — Tear down OpenEMR dev stack
# ---------------------------------------------------------------------------
info "=== Step 4: Tearing down OpenEMR ==="

if [[ -f "${OPENEMR_COMPOSE_DIR}/docker-compose.yml" ]]; then
    if [[ "${KEEP_DATA}" == "true" ]]; then
        info "--keep-data: stopping OpenEMR containers (volumes preserved)."
        docker compose -f "${OPENEMR_COMPOSE_DIR}/docker-compose.yml" down \
            2>/dev/null || true
    else
        info "Removing OpenEMR containers and volumes..."
        docker compose -f "${OPENEMR_COMPOSE_DIR}/docker-compose.yml" down --volumes \
            2>/dev/null || true
    fi
    info "OpenEMR stack removed."
else
    info "OpenEMR compose file not found at ${OPENEMR_COMPOSE_DIR}/docker-compose.yml — skipping."
fi

# ---------------------------------------------------------------------------
# Step 5 — Remove /etc/agentforge/copilot.env
# ---------------------------------------------------------------------------
info "=== Step 5: Removing ${AGENTFORGE_ENV_FILE} ==="

if [[ "${KEEP_DATA}" == "true" ]]; then
    # --keep-data preserves Docker volumes AND the env file. The env file
    # holds the user's ANTHROPIC_API_KEY (not stored anywhere else by
    # install-local.sh) — nuking it forces a re-paste on every reinstall,
    # which makes the script feel hostile to iterate on. Containers /
    # volumes / secrets file are all gated by this flag.
    info "--keep-data: preserving ${AGENTFORGE_ENV_FILE}."
elif [[ -f "${AGENTFORGE_ENV_FILE}" ]] || sudo test -f "${AGENTFORGE_ENV_FILE}" 2>/dev/null; then
    if rm -f "${AGENTFORGE_ENV_FILE}" 2>/dev/null; then
        info "Removed ${AGENTFORGE_ENV_FILE}."
    else
        info "Need sudo to remove ${AGENTFORGE_ENV_FILE}..."
        sudo rm -f "${AGENTFORGE_ENV_FILE}" || warn "Could not remove ${AGENTFORGE_ENV_FILE}."
    fi

    # Remove directory if empty
    AGENTFORGE_ENV_DIR="$(dirname "${AGENTFORGE_ENV_FILE}")"
    if [[ -d "${AGENTFORGE_ENV_DIR}" ]]; then
        rmdir "${AGENTFORGE_ENV_DIR}" 2>/dev/null || \
            sudo rmdir "${AGENTFORGE_ENV_DIR}" 2>/dev/null || true
    fi
else
    info "${AGENTFORGE_ENV_FILE} not found — skipping."
fi

# ---------------------------------------------------------------------------
# Step 6 — Remove local secrets file
# ---------------------------------------------------------------------------
info "=== Step 6: Removing local secrets file ==="

if [[ -f "${LOCAL_SECRETS_FILE}" ]]; then
    if [[ "${KEEP_DATA}" == "true" ]]; then
        info "--keep-data: preserving ${LOCAL_SECRETS_FILE}."
    else
        rm -f "${LOCAL_SECRETS_FILE}"
        info "Removed ${LOCAL_SECRETS_FILE}."
    fi
else
    info "${LOCAL_SECRETS_FILE} not found — skipping."
fi

# ---------------------------------------------------------------------------
# Done
# ---------------------------------------------------------------------------
echo ""
echo "══════════════════════════════════════════════"
echo "  AgentForge Co-Pilot — Local Stack Removed"
echo "══════════════════════════════════════════════"
if [[ "${KEEP_DATA}" == "true" ]]; then
    echo ""
    echo "NOTE: --keep-data was set. Docker volumes were preserved."
    echo "  To also remove volumes, run without --keep-data."
fi
echo ""
echo "To reinstall:"
echo "  bash deploy/install-local.sh --api-key=sk-ant-..."
echo "══════════════════════════════════════════════"
