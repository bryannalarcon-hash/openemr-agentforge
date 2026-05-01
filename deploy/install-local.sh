#!/usr/bin/env bash
# deploy/install-local.sh — One-shot local installer for AgentForge Clinical Co-Pilot
#
# Usage:
#   bash deploy/install-local.sh --api-key=sk-ant-...
#   bash deploy/install-local.sh --api-key=sk-ant-... --without-langfuse
#   bash deploy/install-local.sh --use-cc-proxy
#   bash deploy/install-local.sh -h
#
# Flags:
#   --api-key=KEY        Anthropic API key (required unless --use-cc-proxy)
#   --without-langfuse   Skip Langfuse; agent runs with NoOpTracer
#   --keep-data          Accepted (no-op here; relevant to uninstall-local.sh)
#   --use-cc-proxy       Use local cc-proxy at tools/cc-proxy/ (no key required)
#   -h, --help           Print this help and exit
#
# Platform: Linux / macOS / WSL2

set -euo pipefail

# ---------------------------------------------------------------------------
# Globals
# ---------------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

ANTHROPIC_API_KEY=""
WITHOUT_LANGFUSE=false
KEEP_DATA=false
USE_CC_PROXY=false

LANGFUSE_PUBLIC_KEY="pk-lf-local-dev-12345"
LANGFUSE_SECRET_KEY="sk-lf-local-dev-12345"
LANGFUSE_BASE_URL="http://localhost:3001"

AGENTFORGE_ENV_DIR="/etc/agentforge"
AGENTFORGE_ENV_FILE="${AGENTFORGE_ENV_DIR}/copilot.env"

OPENEMR_COMPOSE_DIR="${REPO_ROOT}/docker/development-easy"
LANGFUSE_COMPOSE_DIR="${REPO_ROOT}/deploy/langfuse"
AGENT_DIR="${REPO_ROOT}/agent"

OPENEMR_URL="http://localhost:8300"
AGENT_URL="http://localhost:3000"
LANGFUSE_HEALTH_URL="http://localhost:3001/api/public/health"

START_TIME=$(date +%s)

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
info()  { echo "[install] INFO:  $*"; }
warn()  { echo "[install] WARN:  $*" >&2; }
error() { echo "[install] ERROR: $*" >&2; }

die() {
    error "$*"
    echo ""
    error "Installation failed. Fix the issue above and re-run:"
    error "  bash deploy/install-local.sh ${_ORIG_ARGS[*]:-}"
    exit 1
}

# Store original args for retry hint
_ORIG_ARGS=("$@")

usage() {
    cat <<'EOF'
Usage: bash deploy/install-local.sh [OPTIONS]

Options:
  --api-key=KEY        Anthropic API key (required unless --use-cc-proxy)
  --without-langfuse   Skip Langfuse stack; agent runs with NoOpTracer
  --keep-data          Accepted flag (no-op at install time; used by uninstall)
  --use-cc-proxy       Use local Claude Code proxy (tools/cc-proxy/); no API key needed
  -h, --help           Print this help and exit

Examples:
  bash deploy/install-local.sh --api-key=sk-ant-xxxxx
  bash deploy/install-local.sh --api-key=sk-ant-xxxxx --without-langfuse
  bash deploy/install-local.sh --use-cc-proxy
EOF
}

wait_for_http() {
    local url="$1"
    local label="$2"
    local timeout_secs="${3:-120}"
    local elapsed=0
    info "Waiting for ${label} at ${url} (timeout ${timeout_secs}s)..."
    until curl -fsS --max-time 5 "${url}" >/dev/null 2>&1; do
        if [[ ${elapsed} -ge ${timeout_secs} ]]; then
            die "Timed out waiting for ${label} to respond at ${url} after ${timeout_secs}s."
        fi
        sleep 3
        elapsed=$((elapsed + 3))
    done
    info "${label} is up (${elapsed}s)."
}

check_port_free() {
    local port="$1"
    if curl -fsS --max-time 1 "http://localhost:${port}" >/dev/null 2>&1; then
        warn "Port ${port} already has something responding — may be fine if idempotent run."
    fi
}

# ---------------------------------------------------------------------------
# Parse flags
# ---------------------------------------------------------------------------
for arg in "$@"; do
    case "${arg}" in
        --api-key=*)
            ANTHROPIC_API_KEY="${arg#--api-key=}"
            ;;
        --without-langfuse)
            WITHOUT_LANGFUSE=true
            ;;
        --keep-data)
            KEEP_DATA=true
            ;;
        --use-cc-proxy)
            USE_CC_PROXY=true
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
# Step 0 — Validate flags
# ---------------------------------------------------------------------------
if [[ "${USE_CC_PROXY}" == "false" && -z "${ANTHROPIC_API_KEY}" ]]; then
    error "An Anthropic API key is required."
    error "  Provide it with --api-key=sk-ant-... or use --use-cc-proxy."
    usage
    exit 1
fi

# ---------------------------------------------------------------------------
# Step 1 — Preflight checks
# ---------------------------------------------------------------------------
info "=== Step 1: Preflight checks ==="

if [[ ! -d "${REPO_ROOT}/.git" ]]; then
    die "Not inside a git repository. Clone the repo and run from within it."
fi

if ! command -v docker &>/dev/null; then
    die "docker not found in PATH. Install Docker Desktop (https://docs.docker.com/get-docker/) and try again."
fi

if ! docker info &>/dev/null; then
    die "Docker daemon is not running. Start Docker Desktop (or 'sudo systemctl start docker') and try again."
fi

if ! docker compose version &>/dev/null; then
    die "'docker compose' v2 plugin not found. Upgrade Docker Desktop or install the compose plugin."
fi

if ! command -v node &>/dev/null; then
    die "node not found in PATH. Install Node.js >= 20 (https://nodejs.org/) and try again."
fi

NODE_VER=$(node --version | sed 's/v//' | cut -d. -f1)
if [[ "${NODE_VER}" -lt 20 ]]; then
    die "Node.js >= 20 required (found v${NODE_VER}.x). Upgrade at https://nodejs.org/."
fi

if ! command -v npm &>/dev/null; then
    die "npm not found in PATH. Install Node.js >= 20 which includes npm."
fi

if ! command -v openssl &>/dev/null; then
    die "openssl not found in PATH. Install openssl and try again."
fi

if ! command -v curl &>/dev/null; then
    die "curl not found in PATH. Install curl and try again."
fi

# Port check (warn only — idempotent runs will have services already bound)
for port in 8300 9300 3000 3001 6379; do
    check_port_free "${port}"
done

info "Preflight checks passed."

# ---------------------------------------------------------------------------
# Step 2 — Bring up OpenEMR dev stack
# ---------------------------------------------------------------------------
info "=== Step 2: Bringing up OpenEMR (docker/development-easy) ==="

if [[ ! -f "${OPENEMR_COMPOSE_DIR}/docker-compose.yml" ]]; then
    die "OpenEMR compose file not found at ${OPENEMR_COMPOSE_DIR}/docker-compose.yml"
fi

docker compose -f "${OPENEMR_COMPOSE_DIR}/docker-compose.yml" up --detach --wait \
    || die "docker compose up failed for OpenEMR. Check logs with: docker compose -f docker/development-easy/docker-compose.yml logs"

info "OpenEMR compose stack is up."

# ---------------------------------------------------------------------------
# Step 3 — Wait for OpenEMR HTTP + restore seed
# ---------------------------------------------------------------------------
info "=== Step 3: Waiting for OpenEMR HTTP health ==="
wait_for_http "${OPENEMR_URL}" "OpenEMR" 300

info "=== Step 3b: Restoring database seed ==="
SEED_SCRIPT="${REPO_ROOT}/deploy/seed/restore.sh"
if [[ ! -f "${SEED_SCRIPT}" ]]; then
    die "Seed script not found at ${SEED_SCRIPT}."
fi

bash "${SEED_SCRIPT}" \
    || die "Seed restore failed. See output above for details."

# Register the Clinical Co-Pilot custom module in OpenEMR's modules table.
# The seed dump captures the upstream OpenEMR DB which doesn't know about our
# custom_modules/oe-module-clinical-copilot/. Without this row the module's
# Bootstrap.php listener never runs (no menu entries) AND tab.php returns
# 401 because globals.php sees the module path as "disabled".
info "Registering Clinical Co-Pilot custom module..."
docker exec "${MYSQL_CONTAINER}" mariadb -uroot -proot openemr -sNe \
    "INSERT INTO modules
        (mod_name, mod_directory, mod_parent, mod_type, mod_active,
         mod_ui_name, mod_relative_link, mod_ui_order, mod_ui_active,
         mod_description, mod_nick_name, mod_enc_menu, directory, date,
         sql_run, type, sql_version, acl_version)
     VALUES (
        'Clinical_Copilot', 'oe-module-clinical-copilot', '', 'custom_modules',
        1, 'Clinical Co-Pilot', '', 0, 1,
        'AgentForge Clinical Co-Pilot AI assistant', 'copilot', 'no',
        'oe-module-clinical-copilot', NOW(), 1, 0, '', ''
     )
     ON DUPLICATE KEY UPDATE
        mod_active=1, mod_ui_active=1, type=0;" 2>/dev/null \
    || warn "Module registration insert failed — check MySQL container."

# ---------------------------------------------------------------------------
# Step 4 — Bring up Redis
# ---------------------------------------------------------------------------
info "=== Step 4: Bringing up Redis ==="

if docker ps --format '{{.Names}}' | grep -q "^agent-redis$"; then
    info "Container 'agent-redis' is already running — skipping."
elif docker ps -a --format '{{.Names}}' | grep -q "^agent-redis$"; then
    info "Container 'agent-redis' exists but is stopped — starting it."
    docker start agent-redis \
        || die "Failed to start existing 'agent-redis' container."
else
    docker run -d --name agent-redis -p 127.0.0.1:6379:6379 redis:7-alpine \
        || die "Failed to start Redis container."
    info "Redis container 'agent-redis' started."
fi

# ---------------------------------------------------------------------------
# Step 5 — Bring up Langfuse (unless --without-langfuse)
# ---------------------------------------------------------------------------
if [[ "${WITHOUT_LANGFUSE}" == "false" ]]; then
    info "=== Step 5: Bringing up Langfuse ==="

    if [[ ! -d "${LANGFUSE_COMPOSE_DIR}" ]]; then
        die "Langfuse compose directory not found at ${LANGFUSE_COMPOSE_DIR}. Check S13 deliverables."
    fi

    if [[ ! -f "${LANGFUSE_COMPOSE_DIR}/.env" ]]; then
        if [[ -f "${LANGFUSE_COMPOSE_DIR}/.env.example" ]]; then
            cp "${LANGFUSE_COMPOSE_DIR}/.env.example" "${LANGFUSE_COMPOSE_DIR}/.env"
            info "Copied .env.example → .env for Langfuse."
        else
            die "No .env or .env.example found in ${LANGFUSE_COMPOSE_DIR}."
        fi
    else
        info "Langfuse .env already exists — skipping copy."
    fi

    docker compose -f "${LANGFUSE_COMPOSE_DIR}/docker-compose.yml" up -d \
        || die "docker compose up failed for Langfuse. Check logs with: docker compose -f deploy/langfuse/docker-compose.yml logs"

    wait_for_http "${LANGFUSE_HEALTH_URL}" "Langfuse" 120
else
    info "=== Step 5: Skipping Langfuse (--without-langfuse) ==="
fi

# ---------------------------------------------------------------------------
# Step 6 — Provision OAuth credentials
# ---------------------------------------------------------------------------
info "=== Step 6: Provisioning OAuth client credentials ==="

MYSQL_CONTAINER="development-easy-mysql-1"
OAUTH_CLIENT_FILE="${REPO_ROOT}/deploy/.local-secrets.env"

run_db_sql() {
    docker exec "${MYSQL_CONTAINER}" mariadb -uroot -proot openemr -sNe "$1" 2>/dev/null
}

# Generate or reuse OAuth creds
if [[ -f "${OAUTH_CLIENT_FILE}" ]]; then
    info "Found existing secrets file at ${OAUTH_CLIENT_FILE} — loading."
    # shellcheck source=/dev/null
    set +u
    source "${OAUTH_CLIENT_FILE}"
    set -u
fi

if [[ -z "${OAUTH_CLIENT_ID:-}" ]]; then
    OAUTH_CLIENT_ID="agentforge-copilot-$(openssl rand -hex 8)"
fi
if [[ -z "${OAUTH_CLIENT_SECRET:-}" ]]; then
    OAUTH_CLIENT_SECRET="$(openssl rand -hex 32)"
fi

# Check if the client already exists in the DB
EXISTING_CLIENT=$(run_db_sql \
    "SELECT client_id FROM oauth_clients WHERE client_id='${OAUTH_CLIENT_ID}' LIMIT 1;" \
    2>/dev/null || true)

if [[ -n "${EXISTING_CLIENT}" ]]; then
    info "OAuth client '${OAUTH_CLIENT_ID}' already registered — skipping registration."
else
    info "Registering OAuth client '${OAUTH_CLIENT_ID}' via OpenEMR dynamic registration..."

    REGISTRATION_RESPONSE=$(curl -fsSL \
        -H "Content-Type: application/json" \
        -d "{
            \"application_type\": \"private\",
            \"redirect_uris\": [\"http://localhost:3000/callback\"],
            \"client_name\": \"AgentForge Co-Pilot\",
            \"token_endpoint_auth_method\": \"client_secret_post\",
            \"contacts\": [\"admin@localhost\"],
            \"scope\": \"openid api:oemr api:fhir api:port user/allergy.read user/appointment.read user/condition.read user/encounter.read user/immunization.read user/medication.read user/observation.read user/patient.read user/procedure.read\",
            \"grant_types\": [\"client_credentials\", \"password\"],
            \"client_id\": \"${OAUTH_CLIENT_ID}\",
            \"client_secret\": \"${OAUTH_CLIENT_SECRET}\"
        }" \
        "${OPENEMR_URL}/oauth2/default/registration" 2>/dev/null) || true

    if [[ -z "${REGISTRATION_RESPONSE}" ]]; then
        warn "Dynamic registration returned empty response — will try direct DB insert."
        # Insert directly into the DB as a fallback
        HASHED_SECRET=$(echo -n "${OAUTH_CLIENT_SECRET}" | openssl dgst -sha256 -binary | openssl base64 -A)
        run_db_sql "INSERT IGNORE INTO oauth_clients
            (client_id, client_secret, client_name, client_role, is_confidential,
             redirect_uri, grant_types, scope, is_enabled, register_date,
             skip_ehr_launch_authorization_flow)
            VALUES (
                '${OAUTH_CLIENT_ID}',
                '${OAUTH_CLIENT_SECRET}',
                'AgentForge Co-Pilot',
                'users',
                1,
                'http://localhost:3000/callback',
                'client_credentials password authorization_code refresh_token',
                'openid fhirUser offline_access user/Patient.read user/Condition.read user/MedicationRequest.read user/Observation.read user/AllergyIntolerance.read user/Encounter.read user/Practitioner.read user/Appointment.read user/DocumentReference.read',
                1,
                NOW(),
                1
            );" 2>/dev/null || warn "Direct DB insert also failed — check openemr container."
    else
        info "Dynamic registration succeeded."
    fi

    # Ensure the client is enabled
    run_db_sql \
        "UPDATE oauth_clients SET is_enabled=1 WHERE client_id='${OAUTH_CLIENT_ID}';" \
        2>/dev/null || warn "Could not enable OAuth client in DB — may need manual step."
fi

# Persist secrets for idempotent re-runs
cat > "${OAUTH_CLIENT_FILE}" <<EOF
# AgentForge local secrets — generated by deploy/install-local.sh
# Do NOT commit this file (it is gitignored).
OAUTH_CLIENT_ID=${OAUTH_CLIENT_ID}
OAUTH_CLIENT_SECRET=${OAUTH_CLIENT_SECRET}
EOF
chmod 600 "${OAUTH_CLIENT_FILE}"
info "Secrets written to ${OAUTH_CLIENT_FILE}."

# ---------------------------------------------------------------------------
# Step 7 — Write /etc/agentforge/copilot.env
# ---------------------------------------------------------------------------
info "=== Step 7: Writing ${AGENTFORGE_ENV_FILE} ==="

EFFECTIVE_API_KEY="${ANTHROPIC_API_KEY}"
if [[ "${USE_CC_PROXY}" == "true" ]]; then
    EFFECTIVE_API_KEY="cc-proxy-local"
fi

write_env_file() {
    local target="$1"
    # OPENEMR_BASE_URL must be the FHIR base — agent's loadConfig() derives
    # tokenUrl + introspectUrl from it. NODE_TLS_REJECT_UNAUTHORIZED=0 needed
    # for the self-signed cert on :9300.
    # OAUTH_DEV_BYPASS_INTROSPECT=true: OpenEMR's introspect endpoint requires
    # client_assertion JWT auth; the simpler client_secret_post path returns
    # active:false for valid tokens. The bypass decodes the JWT locally
    # (verify exp + sub, log iss mismatch). Acceptable on a developer's loopback
    # box; do NOT enable in production.
    # ANTHROPIC_BASE_URL is the cc-proxy URL when --use-cc-proxy was passed;
    # left blank for real-key mode (SDK uses Anthropic's default).
    local anthropic_base_line=""
    if [[ "${USE_CC_PROXY}" == "true" ]]; then
        anthropic_base_line=$'\nANTHROPIC_BASE_URL=http://localhost:8787'
    fi
    cat > "${target}" <<EOF
# AgentForge Co-Pilot environment — generated by deploy/install-local.sh
# Regenerate by re-running: bash deploy/install-local.sh
OAUTH_CLIENT_ID=${OAUTH_CLIENT_ID}
OAUTH_CLIENT_SECRET=${OAUTH_CLIENT_SECRET}
OPENEMR_BASE_URL=https://localhost:9300/apis/default/fhir
COPILOT_API_URL=http://localhost:3000
ANTHROPIC_API_KEY=${EFFECTIVE_API_KEY}${anthropic_base_line}
OAUTH_DEV_BYPASS_INTROSPECT=true
NODE_TLS_REJECT_UNAUTHORIZED=0
CORS_ORIGINS=http://localhost:8300,http://localhost:9300,https://localhost:9300,http://localhost:8301,http://localhost:9301,https://localhost:9301
REDIS_URL=redis://127.0.0.1:6379
NODE_ENV=production
PORT=3000
EOF

    if [[ "${WITHOUT_LANGFUSE}" == "false" ]]; then
        cat >> "${target}" <<EOF
LANGFUSE_BASE_URL=${LANGFUSE_BASE_URL}
LANGFUSE_PUBLIC_KEY=${LANGFUSE_PUBLIC_KEY}
LANGFUSE_SECRET_KEY=${LANGFUSE_SECRET_KEY}
EOF
    fi
}

# Mirror the env file into the OpenEMR container so Bootstrap.php's menu
# listener (S14) and tab.php's password-grant minter can read
# /etc/agentforge/copilot.env from inside the container too.
copy_env_into_openemr_container() {
    local src="$1"
    local container="${MYSQL_CONTAINER%-mysql-1}-openemr-1"
    if ! docker ps --format '{{.Names}}' | grep -q "^${container}$"; then
        warn "OpenEMR container '${container}' not found — skipping env copy."
        return 0
    fi
    local tmp_readable
    tmp_readable=$(mktemp)
    sudo cat "${src}" > "${tmp_readable}"
    docker exec "${container}" mkdir -p /etc/agentforge
    docker cp "${tmp_readable}" "${container}:/etc/agentforge/copilot.env"
    rm -f "${tmp_readable}"
    info "Mirrored env into container '${container}:/etc/agentforge/copilot.env'."
}

# Try writing directly; fall back to sudo
if mkdir -p "${AGENTFORGE_ENV_DIR}" 2>/dev/null && \
   touch "${AGENTFORGE_ENV_FILE}" 2>/dev/null; then
    write_env_file "${AGENTFORGE_ENV_FILE}"
    chmod 600 "${AGENTFORGE_ENV_FILE}"
    info "Wrote ${AGENTFORGE_ENV_FILE}."
else
    info "Need sudo to write to ${AGENTFORGE_ENV_DIR}..."
    sudo mkdir -p "${AGENTFORGE_ENV_DIR}"
    TMP_ENV=$(mktemp)
    write_env_file "${TMP_ENV}"
    sudo cp "${TMP_ENV}" "${AGENTFORGE_ENV_FILE}"
    sudo chmod 600 "${AGENTFORGE_ENV_FILE}"
    rm -f "${TMP_ENV}"
    info "Wrote ${AGENTFORGE_ENV_FILE} (via sudo)."
fi

# Mirror the env into the OpenEMR container.
copy_env_into_openemr_container "${AGENTFORGE_ENV_FILE}"

# ---------------------------------------------------------------------------
# Step 8 — Build + start the agent service
# ---------------------------------------------------------------------------
info "=== Step 8: Building and starting the agent service ==="

if [[ ! -d "${AGENT_DIR}" ]]; then
    die "Agent directory not found at ${AGENT_DIR}."
fi

# Install dependencies
info "Running npm install in agent/..."
npm --prefix "${AGENT_DIR}" install \
    || die "npm install failed in ${AGENT_DIR}."

# Build TypeScript
info "Running npm run build in agent/..."
npm --prefix "${AGENT_DIR}" run build \
    || die "npm run build failed in ${AGENT_DIR}."

# Kill any previously running agent
if pgrep -f "node --experimental-strip-types --no-warnings src/main.ts" >/dev/null 2>&1; then
    info "Stopping previously running agent process..."
    pkill -f "node --experimental-strip-types --no-warnings src/main.ts" || true
    sleep 2
fi

# Load env and start in background. The /etc/agentforge/copilot.env file is
# mode 600 owned by root (sudo-written above); we use `sudo cat` via eval to
# inherit the values into this process, then nohup so node sees them.
# (Setting OPENEMR_BASE_URL to the FHIR base is now in write_env_file.)
info "Starting agent service in background..."
(
    set -a
    eval "$(sudo cat "${AGENTFORGE_ENV_FILE}")"
    set +a
    cd "${AGENT_DIR}"
    nohup node --experimental-strip-types --no-warnings src/main.ts >>/tmp/agent.log 2>&1 &
    echo $! > /tmp/agent.pid
    disown
)
info "Agent started (PID written to /tmp/agent.pid). Logs → /tmp/agent.log"

# ---------------------------------------------------------------------------
# Step 9 — Health-check the agent
# ---------------------------------------------------------------------------
info "=== Step 9: Health-checking agent service ==="
wait_for_http "${AGENT_URL}/health" "Agent service" 60

# ---------------------------------------------------------------------------
# Step 10 — Final summary
# ---------------------------------------------------------------------------
END_TIME=$(date +%s)
ELAPSED=$(( END_TIME - START_TIME ))
ELAPSED_MIN=$(( ELAPSED / 60 ))
ELAPSED_SEC=$(( ELAPSED % 60 ))

LANGFUSE_LINES=""
if [[ "${WITHOUT_LANGFUSE}" == "false" ]]; then
    LANGFUSE_LINES="Langfuse:   http://localhost:3001/   (admin@local.host / password)
            (Click \"Langfuse Observability\" in Misc menu)"
else
    LANGFUSE_LINES="Langfuse:   skipped (--without-langfuse)"
fi

echo ""
echo "══════════════════════════════════════════════"
echo "  AgentForge Co-Pilot — Local Stack Ready"
echo "══════════════════════════════════════════════"
echo ""
echo "OpenEMR:    http://localhost:8300/   (admin / pass)"
echo "Co-Pilot:   Click \"Clinical Co-Pilot\" in Misc menu"
echo "${LANGFUSE_LINES}"
echo ""
echo "Agent svc:  http://localhost:3000/health"
echo "Logs:"
echo "  Agent:     tail -f /tmp/agent.log"
echo "  OpenEMR:   docker compose -f docker/development-easy/docker-compose.yml logs -f openemr"
if [[ "${WITHOUT_LANGFUSE}" == "false" ]]; then
echo "  Langfuse:  docker compose -f deploy/langfuse/docker-compose.yml logs -f"
fi
echo "  Co-Pilot tab: docker exec development-easy-openemr-1 tail -f /tmp/copilot-tab.log"
echo ""
echo "Next: open http://localhost:8300/ in your browser."
echo "══════════════════════════════════════════════"
echo ""
echo "Total install time: ${ELAPSED_MIN}m ${ELAPSED_SEC}s"
