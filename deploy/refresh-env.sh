#!/usr/bin/env bash
# deploy/refresh-env.sh — Top up an existing copilot.env with newly-added
# variables WITHOUT touching values that are already present.
#
# Use case: install-local.sh added new env vars over time
# (LANGFUSE_SAMPLE_RATE, NODE_TLS_REJECT_UNAUTHORIZED, AGENT_KEYS_DIR, ...)
# but installs from older versions of the script never picked them up. This
# script appends only the missing variables, preserving the user's existing
# values and credentials. Safe to re-run.
#
# Does NOT mutate or rotate secrets. Does NOT restart the agent — the user
# decides when to bounce the process.
#
# Usage:
#   bash deploy/refresh-env.sh

set -euo pipefail

ENV_FILE="${AGENTFORGE_ENV_FILE:-/etc/agentforge/copilot.env}"

if ! sudo test -f "${ENV_FILE}"; then
    echo "No env file at ${ENV_FILE}. Run deploy/install-local.sh first." >&2
    exit 1
fi

# Read existing keys (need sudo since the file is mode 600 owned by root).
existing_keys=$(sudo cat "${ENV_FILE}" | grep -oE '^[A-Z_]+=' | tr -d '=' | sort -u)

# (key, default-value) pairs added over time. To extend: append a new pair,
# re-run. The script will skip keys already present.
declare -A defaults=(
    ["NODE_TLS_REJECT_UNAUTHORIZED"]="0"
    ["CORS_ORIGINS"]="*"
    ["REDIS_URL"]="redis://127.0.0.1:6379"
    ["AGENT_KEYS_DIR"]="/etc/agentforge/keys"
    ["NODE_ENV"]="production"
    ["PORT"]="3000"
    ["LANGFUSE_SAMPLE_RATE"]="1.0"
)

added=()
for key in "${!defaults[@]}"; do
    if ! echo "${existing_keys}" | grep -qx "${key}"; then
        added+=("${key}=${defaults[$key]}")
    fi
done

if [[ ${#added[@]} -eq 0 ]]; then
    echo "All known keys are already present in ${ENV_FILE}. Nothing to add."
    exit 0
fi

echo "Adding ${#added[@]} missing key(s) to ${ENV_FILE}:"
printf '  %s\n' "${added[@]}"

# Append via sudo tee (preserve mode 600 owned by root).
{
    echo ""
    echo "# Added by deploy/refresh-env.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printf '%s\n' "${added[@]}"
} | sudo tee -a "${ENV_FILE}" >/dev/null

echo "Done. Restart the agent for the new values to take effect."
