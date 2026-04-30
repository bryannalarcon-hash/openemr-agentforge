#!/usr/bin/env bash
# deploy/probes/setup-locked.sh
#
# Probes the OpenEMR setup.php endpoint and asserts HTTP 403.
#
# setup.php must be inaccessible (403-gated or deleted) after installation to
# prevent credential and schema exposure. This probe verifies the lockdown.
#
# Usage:
#   bash deploy/probes/setup-locked.sh [URL]
#   RAILWAY_URL=https://... bash deploy/probes/setup-locked.sh
#
# Arguments:
#   $1  Base URL of the deployed OpenEMR service (e.g. https://openemr.up.railway.app).
#       Falls back to the $RAILWAY_URL environment variable.
#       Note: if separate agent and openemr domains exist, pass the OpenEMR domain here.
#
# Exit codes:
#   0  HTTP 403 received — setup.php is locked, probe passed.
#   1  Any other response (200, 301, 404, connection error) — probe failed.
#       A 200 means setup.php is dangerously accessible.
#       A 404 is also acceptable (file deleted) but 403 is the standard posture.

set -euo pipefail

PROBE_URL="${1:-${RAILWAY_URL:-}}"

if [[ -z "$PROBE_URL" ]]; then
    echo "[setup-locked] ERROR: no URL provided. Pass as \$1 or set RAILWAY_URL." >&2
    exit 1
fi

# Strip trailing slash.
PROBE_URL="${PROBE_URL%/}"
TARGET="${PROBE_URL}/setup.php"

HTTP_CODE=$(curl --silent --output /dev/null --write-out "%{http_code}" \
    --connect-timeout 10 --max-time 30 \
    "$TARGET")

if [[ "$HTTP_CODE" == "403" ]]; then
    echo "[setup-locked] PASS  ${TARGET} → HTTP ${HTTP_CODE} (locked)"
    exit 0
elif [[ "$HTTP_CODE" == "404" ]]; then
    # setup.php deleted is also acceptable — document as a warning-pass.
    echo "[setup-locked] PASS  ${TARGET} → HTTP ${HTTP_CODE} (file not found — treated as locked)"
    exit 0
elif [[ "$HTTP_CODE" == "200" ]]; then
    echo "[setup-locked] FAIL  ${TARGET} → HTTP ${HTTP_CODE} (DANGEROUS: setup.php is publicly accessible)" >&2
    echo "               Fix: add a 403 gate in the web server config, or delete setup.php." >&2
    exit 1
else
    echo "[setup-locked] FAIL  ${TARGET} → HTTP ${HTTP_CODE} (expected 403)" >&2
    exit 1
fi
