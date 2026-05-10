#!/usr/bin/env bash
# deploy/install-local.sh — One-shot local installer for AgentForge Clinical Co-Pilot
#
# LOCAL-DEV ONLY. This script boots the agent via `nohup ... &` and writes
# config to /etc/agentforge/copilot.env. It is NOT used in any deployed
# environment — Railway / production deployments build from Dockerfile.agent
# and inject env vars through the platform's secret management. If you need
# a process supervisor (restart-on-crash, log rotation), deploy via the
# Railway path documented in deploy/RAILWAY.md instead.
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
MYSQL_CONTAINER="development-easy-mysql-1"

OPENEMR_URL="http://localhost:8300"
AGENT_URL="http://localhost:3000"
LANGFUSE_HEALTH_URL="http://localhost:3001/api/public/health"

# Public-facing URL for SMART app launch / OAuth redirects. Set this to a
# tunnel URL (localtunnel/cloudflared/ngrok) when the deploy needs to be
# reachable from a reviewer's browser; defaults to OPENEMR_URL for pure
# loopback use. Override via env: OPENEMR_PUBLIC_URL=https://my-tunnel.tld
OPENEMR_PUBLIC_URL="${OPENEMR_PUBLIC_URL:-${OPENEMR_URL}}"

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
    # Re-install ergonomics: when a previous install left a key in the env
    # file, reuse it silently rather than forcing the user to retype it.
    # Only matters on re-runs; first-time installs still require --api-key.
    if [[ -f "${AGENTFORGE_ENV_FILE}" ]] || sudo test -f "${AGENTFORGE_ENV_FILE}" 2>/dev/null; then
        EXISTING_KEY=$(sudo cat "${AGENTFORGE_ENV_FILE}" 2>/dev/null | grep -E '^ANTHROPIC_API_KEY=' | head -1 | cut -d= -f2-)
        if [[ -n "${EXISTING_KEY}" && "${EXISTING_KEY}" != "cc-proxy-local" ]]; then
            ANTHROPIC_API_KEY="${EXISTING_KEY}"
            info "Re-using ANTHROPIC_API_KEY from existing ${AGENTFORGE_ENV_FILE} (pass --api-key=... to override)."
        fi
    fi
fi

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

# Re-point any SMART-launchable client baked into the seed at the deploy's
# public URL. The seed ships with http://localhost:8300/... which is correct
# for pure-loopback installs; tunneled deploys override via OPENEMR_PUBLIC_URL.
SEED_LAUNCH_URI="${OPENEMR_PUBLIC_URL}/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php"
info "Pointing SMART-launchable clients at ${SEED_LAUNCH_URI}..."
docker exec "${MYSQL_CONTAINER}" mariadb -uroot -proot openemr -sNe \
    "UPDATE oauth_clients
        SET initiate_login_uri = '${SEED_LAUNCH_URI}',
            redirect_uri       = '${SEED_LAUNCH_URI}'
      WHERE FIND_IN_SET('launch', REPLACE(scope, ' ', ',')) > 0;" 2>/dev/null \
    || warn "SMART launch URI update failed — reviewer's Launch button may 500."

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

    # Apply 30-day TTL to ClickHouse event tables so traces don't grow
    # unbounded. Idempotent — safe to re-run.
    bash "${LANGFUSE_COMPOSE_DIR}/apply-ttl.sh" \
        || warn "Could not apply ClickHouse TTL — tables will grow unbounded."
else
    info "=== Step 5: Skipping Langfuse (--without-langfuse) ==="
fi

# ---------------------------------------------------------------------------
# Step 6 — Provision OAuth credentials
# ---------------------------------------------------------------------------
info "=== Step 6: Provisioning OAuth client credentials ==="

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

    # SMART app launch URL — must be publicly reachable from the reviewer's
    # browser when the deploy is tunneled. tab.php is our launch landing page;
    # it ignores iss/launch/aud and renders the Co-Pilot panel using the
    # active OpenEMR session's pid (already authenticated when Launch is
    # clicked from inside OpenEMR's "SMART Enabled Apps" card).
    SMART_LAUNCH_URI="${OPENEMR_PUBLIC_URL}/interface/modules/custom_modules/oe-module-clinical-copilot/public/tab.php"

    # `launch` scope is what makes the client appear in OpenEMR's "SMART
    # Enabled Apps" card (see SmartLaunchController::getSMARTClients).
    SMART_SCOPE="launch openid fhirUser offline_access user/Patient.read user/Condition.read user/MedicationRequest.read user/Observation.read user/AllergyIntolerance.read user/Encounter.read user/Practitioner.read user/Appointment.read user/DocumentReference.read"

    REGISTRATION_RESPONSE=$(curl -fsSL \
        -H "Content-Type: application/json" \
        -d "{
            \"application_type\": \"private\",
            \"redirect_uris\": [\"${SMART_LAUNCH_URI}\"],
            \"initiate_login_uri\": \"${SMART_LAUNCH_URI}\",
            \"client_name\": \"AgentForge Clinical Co-Pilot\",
            \"token_endpoint_auth_method\": \"client_secret_post\",
            \"contacts\": [\"admin@localhost\"],
            \"scope\": \"${SMART_SCOPE}\",
            \"grant_types\": [\"client_credentials\", \"password\", \"authorization_code\", \"refresh_token\"],
            \"client_id\": \"${OAUTH_CLIENT_ID}\",
            \"client_secret\": \"${OAUTH_CLIENT_SECRET}\"
        }" \
        "${OPENEMR_URL}/oauth2/default/registration" 2>/dev/null) || true

    if [[ -z "${REGISTRATION_RESPONSE}" ]]; then
        warn "Dynamic registration returned empty response — will try direct DB insert."
        run_db_sql "INSERT IGNORE INTO oauth_clients
            (client_id, client_secret, client_name, client_role, is_confidential,
             redirect_uri, initiate_login_uri, grant_types, scope, is_enabled,
             register_date, skip_ehr_launch_authorization_flow)
            VALUES (
                '${OAUTH_CLIENT_ID}',
                '${OAUTH_CLIENT_SECRET}',
                'AgentForge Clinical Co-Pilot',
                'users',
                1,
                '${SMART_LAUNCH_URI}',
                '${SMART_LAUNCH_URI}',
                'client_credentials password authorization_code refresh_token',
                '${SMART_SCOPE}',
                1,
                NOW(),
                1
            );" 2>/dev/null || warn "Direct DB insert also failed — check openemr container."
    else
        info "Dynamic registration succeeded."
    fi

    # Ensure the client is enabled and SMART-launch fields are set even if a
    # prior run created a row with the old (pre-SMART) shape.
    run_db_sql "UPDATE oauth_clients
                  SET is_enabled = 1,
                      initiate_login_uri = '${SMART_LAUNCH_URI}',
                      redirect_uri       = '${SMART_LAUNCH_URI}',
                      scope              = '${SMART_SCOPE}'
                WHERE client_id = '${OAUTH_CLIENT_ID}';" 2>/dev/null \
        || warn "Could not refresh OAuth client SMART fields in DB."
fi

# ---------------------------------------------------------------------------
# Step 6b — Register a SECOND OAuth client for SMART Backend Services
# ---------------------------------------------------------------------------
# OpenEMR's client_credentials grant requires JWT-asserted client auth
# (private_key_jwt) per the SMART Backend Services spec. Our user-facing
# client uses client_secret_post; the prewarm worker uses this second
# client for system-token mints. The agent serves its public JWKS at
# /.well-known/jwks.json so OpenEMR can verify the signed client_assertion.
info "=== Step 6b: Provisioning SMART Backend Services OAuth client ==="

# Container-internal hostname for the agent's JWKS endpoint. host.docker.internal
# is unreliable on WSL2 (resolves to LAN IP), so use the Docker bridge gateway.
AGENT_JWKS_URI="${AGENT_JWKS_URI:-http://172.17.0.1:3000/.well-known/jwks.json}"
SYSTEM_SCOPE="system/Patient.read system/Condition.read system/MedicationRequest.read system/Observation.read system/AllergyIntolerance.read system/Encounter.read system/Practitioner.read system/Appointment.read system/DocumentReference.read system/CareTeam.read"

# Re-use the system client across re-runs.
if [[ -z "${OAUTH_SYSTEM_CLIENT_ID:-}" ]]; then
    info "Registering new SMART Backend Services client..."
    SYS_REG_RESP=$(curl -fsSL -k \
        -H "Content-Type: application/json" \
        -d "{
            \"application_type\": \"private\",
            \"client_name\": \"AgentForge Co-Pilot (system)\",
            \"redirect_uris\": [\"http://localhost:3000/oauth-not-used\"],
            \"token_endpoint_auth_method\": \"private_key_jwt\",
            \"jwks_uri\": \"${AGENT_JWKS_URI}\",
            \"scope\": \"${SYSTEM_SCOPE}\",
            \"grant_types\": [\"client_credentials\"],
            \"contacts\": [\"admin@localhost\"]
        }" \
        "https://localhost:9300/oauth2/default/registration" 2>/dev/null) || true
    OAUTH_SYSTEM_CLIENT_ID=$(echo "${SYS_REG_RESP}" | python3 -c \
        "import sys,json; print(json.load(sys.stdin).get('client_id',''))" 2>/dev/null || echo "")
fi

if [[ -n "${OAUTH_SYSTEM_CLIENT_ID}" ]]; then
    run_db_sql "UPDATE oauth_clients
                  SET is_enabled = 1,
                      jwks_uri   = '${AGENT_JWKS_URI}',
                      scope      = '${SYSTEM_SCOPE}'
                WHERE client_id = '${OAUTH_SYSTEM_CLIENT_ID}';" 2>/dev/null \
        || warn "Could not refresh system OAuth client fields."
    info "System OAuth client: ${OAUTH_SYSTEM_CLIENT_ID}"
else
    warn "Failed to register the SMART Backend Services system client — prewarm will use cold cache."
fi

# ---------------------------------------------------------------------------
# Step 6c — Pin OpenEMR's OAuth issuer (`site_addr_oath`) to the SPA origin
# ---------------------------------------------------------------------------
# OpenEMR's OAuth provider validates the `aud` claim against
# `globals.site_addr_oath`. The shipped default is `https://localhost:9300`
# (HTTPS, self-signed cert) — fine for backend-services traffic but it
# forces every browser-based OAuth round-trip through a self-signed cert
# warning. For local dev we pin it to the HTTP origin the SPA is served
# from so the entire flow stays on one trusted-by-the-browser host
# (`http://localhost:8300`). Production deploys behind a real TLS cert
# should set this to whatever public URL serves OpenEMR.
info "=== Step 6c: Pinning site_addr_oath to ${OPENEMR_PUBLIC_URL} ==="
run_db_sql "UPDATE globals SET gl_value = '${OPENEMR_PUBLIC_URL}'
              WHERE gl_name = 'site_addr_oath';" 2>/dev/null \
    || warn "Could not refresh site_addr_oath — OAuth aud may mismatch."

# Backfill missing scopes on the SMART Backend Services system client.
# OpenEMR's OAuth provider strips any scope from a token mint that
# isn't on the registered client's scope list — so a SAFE_SCOPES update
# in agent/src/fhir/oauth.ts isn't enough by itself, the DB row also
# needs the full list. (Idempotent: NOT LIKE guard keeps repeated
# install runs from doubling the scope string.)
if [[ -n "${OAUTH_SYSTEM_CLIENT_ID:-}" ]]; then
    info "Backfilling system/CareTeam.read on system client ${OAUTH_SYSTEM_CLIENT_ID}..."
    run_db_sql "UPDATE oauth_clients
                  SET scope = CONCAT(scope, ' system/CareTeam.read')
                WHERE client_id = '${OAUTH_SYSTEM_CLIENT_ID}'
                  AND scope NOT LIKE '%system/CareTeam.read%';" 2>/dev/null \
        || warn "Could not backfill CareTeam scope — modern-dashboard CareTeamCard may 401."
fi

# ---------------------------------------------------------------------------
# Step 6d — Provision OAuth client for the Modern Dashboard SPA
# ---------------------------------------------------------------------------
# The SPA is a browser-side public client. OpenEMR's dynamic registration
# endpoint does not currently accept `token_endpoint_auth_method: none`,
# so we register with `client_secret_post` and ship the secret in the
# SPA bundle. PKCE (S256) is what proves redemption rights — the
# secret is a public-client identifier the auth server happens to
# require. See `interface/modules/custom_modules/oe-module-modern-dashboard/spa/lib/oauth.ts`.
info "=== Step 6d: Provisioning Modern Dashboard SPA OAuth client ==="
MDASH_REDIRECT_URI="${OPENEMR_PUBLIC_URL}/interface/modules/custom_modules/oe-module-modern-dashboard/public/auth/callback/"
# user/*.read so the cross-patient picker works for clinicians; .read
# (not .rs) because OpenEMR 7.0.x rejects some `.rs` variants. See the
# `SCOPES` constant in spa/lib/oauth.ts for the matching SPA-side list.
MDASH_SCOPE="openid fhirUser offline_access user/Patient.read user/AllergyIntolerance.read user/Condition.read user/MedicationRequest.read user/CareTeam.read user/Encounter.read user/Observation.read"
if [[ -z "${MDASH_OAUTH_CLIENT_ID:-}" ]]; then
    info "Registering new Modern Dashboard OAuth client..."
    MDASH_REG_RESP=$(curl -fsSL -k \
        -H "Content-Type: application/json" \
        -d "{
            \"application_type\": \"private\",
            \"client_name\": \"Modern Patient Dashboard\",
            \"redirect_uris\": [\"${MDASH_REDIRECT_URI}\"],
            \"token_endpoint_auth_method\": \"client_secret_post\",
            \"scope\": \"${MDASH_SCOPE}\",
            \"grant_types\": [\"authorization_code\", \"refresh_token\"],
            \"contacts\": [\"admin@localhost\"]
        }" \
        "${OPENEMR_PUBLIC_URL}/oauth2/default/registration" 2>/dev/null) || true
    MDASH_OAUTH_CLIENT_ID=$(echo "${MDASH_REG_RESP}" | python3 -c \
        "import sys,json; print(json.load(sys.stdin).get('client_id',''))" 2>/dev/null || echo "")
    MDASH_OAUTH_CLIENT_SECRET=$(echo "${MDASH_REG_RESP}" | python3 -c \
        "import sys,json; print(json.load(sys.stdin).get('client_secret',''))" 2>/dev/null || echo "")
fi

# Admin-enable the client (public registrations are pending by default
# per `oauth_app_manual_approval=0` — the global is honored, but the
# `is_enabled=1` flag still needs to be set for the client to issue
# tokens).
if [[ -n "${MDASH_OAUTH_CLIENT_ID}" ]]; then
    run_db_sql "UPDATE oauth_clients SET is_enabled = 1
                WHERE client_id = '${MDASH_OAUTH_CLIENT_ID}';" 2>/dev/null \
        || warn "Could not enable Modern Dashboard OAuth client — check oauth_clients DB row."
    info "Modern Dashboard OAuth client: ${MDASH_OAUTH_CLIENT_ID}"
else
    warn "Failed to register Modern Dashboard OAuth client — SPA OAuth flow will fail until manually registered."
fi

# Generate the agent ↔ OpenEMR shared HMAC secret on first install,
# reuse on re-runs. tab.php signs identity JWTs with this; the agent
# verifies. Replaces the previous brittle password-grant token mint
# (which only worked when the user's password was 'pass').
if [[ -z "${AGENT_HMAC_SECRET:-}" ]]; then
    AGENT_HMAC_SECRET="$(openssl rand -hex 32)"
fi

# Persist secrets for idempotent re-runs
cat > "${OAUTH_CLIENT_FILE}" <<EOF
# AgentForge local secrets — generated by deploy/install-local.sh
# Do NOT commit this file (it is gitignored).
OAUTH_CLIENT_ID=${OAUTH_CLIENT_ID}
OAUTH_CLIENT_SECRET=${OAUTH_CLIENT_SECRET}
OAUTH_SYSTEM_CLIENT_ID=${OAUTH_SYSTEM_CLIENT_ID:-}
MDASH_OAUTH_CLIENT_ID=${MDASH_OAUTH_CLIENT_ID:-}
MDASH_OAUTH_CLIENT_SECRET=${MDASH_OAUTH_CLIENT_SECRET:-}
AGENT_HMAC_SECRET=${AGENT_HMAC_SECRET}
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
OAUTH_SYSTEM_CLIENT_ID=${OAUTH_SYSTEM_CLIENT_ID:-}
AGENT_HMAC_SECRET=${AGENT_HMAC_SECRET}
OPENEMR_BASE_URL=https://localhost:9300/apis/default/fhir
COPILOT_API_URL=http://localhost:3000
ANTHROPIC_API_KEY=${EFFECTIVE_API_KEY}${anthropic_base_line}
NODE_TLS_REJECT_UNAUTHORIZED=0
CORS_ORIGINS=*
REDIS_URL=redis://127.0.0.1:6379
AGENT_KEYS_DIR=/etc/agentforge/keys
NODE_ENV=production
PORT=3000
LANGFUSE_SAMPLE_RATE=1.0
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
# Step 8b — Build the Modern Dashboard SPA with the OAuth client baked in
# ---------------------------------------------------------------------------
# The SPA is a static export. The OAuth client_id + client_secret +
# OAuth issuer origin are inlined at build time via NEXT_PUBLIC_*
# env vars (Next.js's standard for client-visible config). Re-running
# this step is a no-op when client_id matches what's already inlined,
# but cheap to repeat (~25s).
info "=== Step 8b: Building Modern Dashboard SPA ==="
MDASH_DIR="${REPO_ROOT}/interface/modules/custom_modules/oe-module-modern-dashboard"
if [[ -d "${MDASH_DIR}/spa" ]] && [[ -n "${MDASH_OAUTH_CLIENT_ID:-}" ]]; then
    npm --prefix "${MDASH_DIR}/spa" install --no-audit --no-fund \
        || warn "Modern Dashboard SPA: npm install failed."
    (
        cd "${MDASH_DIR}/spa"
        NEXT_PUBLIC_OAUTH_CLIENT_ID="${MDASH_OAUTH_CLIENT_ID}" \
        NEXT_PUBLIC_OAUTH_CLIENT_SECRET="${MDASH_OAUTH_CLIENT_SECRET}" \
        NEXT_PUBLIC_AGENT_BASE_URL="${AGENT_URL}" \
        npm run build
    ) || warn "Modern Dashboard SPA: build failed."
    if [[ -d "${MDASH_DIR}/spa/out" ]]; then
        rm -rf "${MDASH_DIR}/public"
        mv "${MDASH_DIR}/spa/out" "${MDASH_DIR}/public"
        info "Modern Dashboard SPA built and deployed to ${MDASH_DIR}/public/"
    fi
else
    warn "Modern Dashboard SPA: skipped (missing dir or client_id)."
fi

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
