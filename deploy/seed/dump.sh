#!/usr/bin/env bash
# deploy/seed/dump.sh — Re-capture the OpenEMR seed from the running DB
#
# Run this whenever you add patients / data and want to update the seed.
# The output replaces deploy/seed/openemr-seed.sql.gz in-place; commit the
# result to update the canonical seed for everyone else.
#
# What is data-excluded (schemas are still captured separately so OpenEMR can boot):
#   log                 — audit log; OpenEMR writes here on EVERY query
#   api_log             — API request log; required by FHIR endpoint logging
#
# All other tables — INCLUDING lang_definitions / lang_constants /
# log_comment_encrypt — are dumped IN FULL. Earlier exclusions broke OpenEMR
# at boot (translation infinite-recursion + audit-write 1146 errors).
#
# Usage:
#   bash deploy/seed/dump.sh
#
# Requirements:
#   - Docker Compose stack running (docker/development-easy)
#   - gzip available on the host

set -euo pipefail

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SEED_FILE="${SCRIPT_DIR}/openemr-seed.sql.gz"
CONTAINER="development-easy-mysql-1"
DB="openemr"
DB_USER="root"
DB_PASS="root"

# Tables whose DATA we drop (schema still captured below). These accumulate
# millions of rows in production; ship empty so OpenEMR can write to them.
EXCLUDE_DATA_TABLES=(
    log
    api_log
)

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
info()  { echo "[dump.sh] INFO:  $*"; }
error() { echo "[dump.sh] ERROR: $*" >&2; }

die() {
    local code=${1}; shift
    error "$*"
    exit "${code}"
}

get_count() {
    local table="$1"
    docker exec "${CONTAINER}" mariadb -u"${DB_USER}" -p"${DB_PASS}" -sNe \
        "SELECT COUNT(*) FROM ${DB}.${table};" 2>/dev/null
}

# ---------------------------------------------------------------------------
# Pre-flight checks
# ---------------------------------------------------------------------------
info "Running pre-flight checks..."

if ! command -v docker &>/dev/null; then
    die 1 "docker not found in PATH."
fi

if ! command -v gzip &>/dev/null; then
    die 1 "gzip not found in PATH."
fi

if ! docker ps --format '{{.Names}}' | grep -q "^${CONTAINER}$"; then
    error "Container '${CONTAINER}' is not running."
    error "Start with: cd docker/development-easy && docker compose up -d --wait"
    die 1 "Docker Compose stack is not up."
fi

info "Pre-flight checks passed."

# ---------------------------------------------------------------------------
# Build the --ignore-table flags for the data-bearing dump pass
# ---------------------------------------------------------------------------
IGNORE_FLAGS=()
for tbl in "${EXCLUDE_DATA_TABLES[@]}"; do
    IGNORE_FLAGS+=("--ignore-table=${DB}.${tbl}")
done

# ---------------------------------------------------------------------------
# Dump in two passes:
#   1. Full data dump excluding log/api_log
#   2. Schema-only for log/api_log so OpenEMR has the tables to write to
# ---------------------------------------------------------------------------
info "Dumping '${DB}' database (data-excluding: ${EXCLUDE_DATA_TABLES[*]})..."
info "Output: ${SEED_FILE}"

TMPDATA="$(mktemp /tmp/openemr-seed-data-XXXXXX.sql)"
TMPSCHEMA="$(mktemp /tmp/openemr-seed-schema-XXXXXX.sql)"

if ! docker exec "${CONTAINER}" mariadb-dump \
        -u"${DB_USER}" -p"${DB_PASS}" \
        --single-transaction \
        --routines \
        --triggers \
        --skip-lock-tables \
        "${IGNORE_FLAGS[@]}" \
        "${DB}" 2>/dev/null > "${TMPDATA}"; then
    rm -f "${TMPDATA}" "${TMPSCHEMA}"
    die 2 "mariadb-dump (data pass) failed."
fi

if ! docker exec "${CONTAINER}" mariadb-dump \
        -u"${DB_USER}" -p"${DB_PASS}" \
        --no-data \
        "${DB}" "${EXCLUDE_DATA_TABLES[@]}" 2>/dev/null > "${TMPSCHEMA}"; then
    rm -f "${TMPDATA}" "${TMPSCHEMA}"
    die 2 "mariadb-dump (schema pass for log/api_log) failed."
fi

cat "${TMPDATA}" "${TMPSCHEMA}" | gzip -9 > "${SEED_FILE}"
rm -f "${TMPDATA}" "${TMPSCHEMA}"
chmod 644 "${SEED_FILE}"

COMPRESSED_SIZE=$(du -sh "${SEED_FILE}" | cut -f1)
info "Seed file written: ${SEED_FILE} (${COMPRESSED_SIZE} compressed)"

# ---------------------------------------------------------------------------
# Print row counts so the caller can update MANIFEST.md if needed
# ---------------------------------------------------------------------------
echo ""
echo "========================================================"
echo "  Seed captured — row counts:"
echo "========================================================"
for tbl in patient_data lists prescriptions form_encounter procedure_result \
           procedure_order forms immunizations users facility; do
    cnt=$(get_count "${tbl}" 2>/dev/null || echo "?")
    printf "  %-30s %s\n" "${tbl}" "${cnt}"
done
echo ""
echo "  Compressed size: ${COMPRESSED_SIZE}"
echo ""
echo "  If these counts differ from MANIFEST.md, update the MANIFEST"
echo "  and the EXPECTED_* constants in restore.sh, then commit:"
echo "    git add deploy/seed/openemr-seed.sql.gz deploy/seed/MANIFEST.md deploy/seed/restore.sh"
echo "    git commit -m 'feat(deploy/seed): refresh seed with updated patient data'"
echo "========================================================"
