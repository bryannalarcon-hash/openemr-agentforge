#!/usr/bin/env bash
# deploy/probes/audit-config.sh
#
# Connects to OpenEMR's MySQL database and verifies that PHI-safe audit
# logging settings are correctly configured per ARCHITECTURE.md §6.2 and
# AUDIT.md §5.3.
#
# Checks:
#   api_log_option            = 1  (Minimal Logging — no FHIR body capture)
#   enable_auditlog_encryption = 1  (audit log encrypted at rest)
#
# Usage:
#   MYSQL_HOST=... MYSQL_PORT=3306 MYSQL_USER=... MYSQL_PASSWORD=... \
#     MYSQL_DATABASE=openemr bash deploy/probes/audit-config.sh
#
# Environment variables (all required):
#   MYSQL_HOST      Hostname or IP of the MySQL server.
#   MYSQL_PORT      Port (default: 3306).
#   MYSQL_USER      MySQL username with SELECT on the openemr database.
#   MYSQL_PASSWORD  MySQL password.
#   MYSQL_DATABASE  Database name (default: openemr).
#
# Exit codes:
#   0  Both settings correct — probe passed.
#   1  One or more settings incorrect or connection failed — probe failed.

set -euo pipefail

MYSQL_HOST="${MYSQL_HOST:-}"
MYSQL_PORT="${MYSQL_PORT:-3306}"
MYSQL_USER="${MYSQL_USER:-}"
MYSQL_PASSWORD="${MYSQL_PASSWORD:-}"
MYSQL_DATABASE="${MYSQL_DATABASE:-openemr}"

if [[ -z "$MYSQL_HOST" || -z "$MYSQL_USER" || -z "$MYSQL_PASSWORD" ]]; then
    echo "[audit-config] ERROR: MYSQL_HOST, MYSQL_USER, and MYSQL_PASSWORD must be set." >&2
    exit 1
fi

# Helper: query a single gl_value from globals table.
query_global() {
    local gl_name="$1"
    mysql \
        --host="$MYSQL_HOST" \
        --port="$MYSQL_PORT" \
        --user="$MYSQL_USER" \
        --password="$MYSQL_PASSWORD" \
        --database="$MYSQL_DATABASE" \
        --skip-column-names \
        --silent \
        --execute="SELECT COALESCE(gl_value, '') FROM globals WHERE gl_name = '${gl_name}' LIMIT 1;" \
        2>/dev/null
}

PASS=true

# ── Check 1: api_log_option = 1 ─────────────────────────────────────────────
API_LOG_OPTION=$(query_global "api_log_option" || echo "ERROR")
if [[ "$API_LOG_OPTION" == "1" ]]; then
    echo "[audit-config] PASS  api_log_option = ${API_LOG_OPTION} (Minimal Logging)"
else
    echo "[audit-config] FAIL  api_log_option = '${API_LOG_OPTION}' (expected '1' = Minimal Logging)" >&2
    echo "               Fix: Admin → Globals → Logging → API log option → Minimal Logging (1)" >&2
    echo "               Or:  UPDATE globals SET gl_value = '1' WHERE gl_name = 'api_log_option';" >&2
    PASS=false
fi

# ── Check 2: enable_auditlog_encryption = 1 ─────────────────────────────────
AUDIT_ENCRYPTION=$(query_global "enable_auditlog_encryption" || echo "ERROR")
if [[ "$AUDIT_ENCRYPTION" == "1" ]]; then
    echo "[audit-config] PASS  enable_auditlog_encryption = ${AUDIT_ENCRYPTION}"
else
    echo "[audit-config] FAIL  enable_auditlog_encryption = '${AUDIT_ENCRYPTION}' (expected '1')" >&2
    echo "               Fix: Admin → Globals → Logging → Enable Audit Log Encryption → Yes" >&2
    echo "               Or:  UPDATE globals SET gl_value = '1' WHERE gl_name = 'enable_auditlog_encryption';" >&2
    PASS=false
fi

if [[ "$PASS" == "true" ]]; then
    echo "[audit-config] All PHI-safe audit settings confirmed."
    exit 0
else
    echo "[audit-config] FAIL  One or more audit settings are not PHI-safe. See above." >&2
    exit 1
fi
