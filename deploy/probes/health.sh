#!/usr/bin/env bash
# deploy/probes/health.sh
#
# Probes the agent service /health endpoint and asserts HTTP 200.
#
# Usage:
#   bash deploy/probes/health.sh [URL]
#   RAILWAY_URL=https://... bash deploy/probes/health.sh
#
# Arguments:
#   $1  Base URL of the deployed service (e.g. https://agent.up.railway.app).
#       Falls back to the $RAILWAY_URL environment variable.
#
# Exit codes:
#   0  HTTP 200 received — probe passed.
#   1  Non-200 response or connection error — probe failed.

set -euo pipefail

PROBE_URL="${1:-${RAILWAY_URL:-}}"

if [[ -z "$PROBE_URL" ]]; then
    echo "[health] ERROR: no URL provided. Pass as \$1 or set RAILWAY_URL." >&2
    exit 1
fi

# Strip trailing slash.
PROBE_URL="${PROBE_URL%/}"
TARGET="${PROBE_URL}/health"

HTTP_CODE=$(curl --silent --output /dev/null --write-out "%{http_code}" \
    --connect-timeout 10 --max-time 30 \
    "$TARGET")

if [[ "$HTTP_CODE" == "200" ]]; then
    echo "[health] PASS  ${TARGET} → HTTP ${HTTP_CODE}"
    exit 0
else
    echo "[health] FAIL  ${TARGET} → HTTP ${HTTP_CODE} (expected 200)" >&2
    exit 1
fi
