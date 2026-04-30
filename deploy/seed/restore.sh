#!/usr/bin/env bash
# deploy/seed/restore.sh — Deterministic OpenEMR DB seeder
#
# Drops and recreates the `openemr` database from the checked-in seed dump,
# then verifies row counts match the documented baseline.
#
# Usage:
#   bash deploy/seed/restore.sh
#
# Requirements:
#   - Docker Compose stack running (docker/development-easy)
#   - mariadb client available inside the mysql container (development-easy-mysql-1)
#
# Exit codes:
#   0  — success
#   1  — pre-flight check failed (stack not up, seed file missing, etc.)
#   2  — restore failed
#   3  — sanity-check failed (row counts do not match expected values)

set -euo pipefail

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
COMPOSE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/docker/development-easy"
SEED_FILE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/openemr-seed.sql.gz"
CONTAINER="development-easy-mysql-1"
DB="openemr"
DB_USER="root"
DB_PASS="root"

# Expected row counts (captured from the Synthea seed — 2025-04-30)
EXPECTED_PATIENTS=33
EXPECTED_LISTS=1629
EXPECTED_PRESCRIPTIONS=228
EXPECTED_ENCOUNTERS=2344
EXPECTED_PROCEDURE_RESULTS=12496

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
info()  { echo "[restore.sh] INFO:  $*"; }
warn()  { echo "[restore.sh] WARN:  $*" >&2; }
error() { echo "[restore.sh] ERROR: $*" >&2; }

die() {
    local code=${1}; shift
    error "$*"
    exit "${code}"
}

run_sql() {
    docker exec "${CONTAINER}" mariadb -u"${DB_USER}" -p"${DB_PASS}" -e "$1" 2>/dev/null
}

run_sql_db() {
    docker exec "${CONTAINER}" mariadb -u"${DB_USER}" -p"${DB_PASS}" "${DB}" -e "$1" 2>/dev/null
}

get_count() {
    local table="$1"
    docker exec "${CONTAINER}" mariadb -u"${DB_USER}" -p"${DB_PASS}" -sNe \
        "SELECT COUNT(*) FROM ${DB}.${table};" 2>/dev/null
}

# ---------------------------------------------------------------------------
# Step 1 — Pre-flight checks
# ---------------------------------------------------------------------------
info "Running pre-flight checks..."

# Check Docker is available
if ! command -v docker &>/dev/null; then
    die 1 "docker not found in PATH. Install Docker and try again."
fi

# Check the seed file exists
if [[ ! -f "${SEED_FILE}" ]]; then
    die 1 "Seed file not found: ${SEED_FILE}. Run 'git lfs pull' or check deploy/seed/."
fi

# Check the container is running
if ! docker ps --format '{{.Names}}' | grep -q "^${CONTAINER}$"; then
    error "Container '${CONTAINER}' is not running."
    error "Start the stack with:"
    error "  cd ${COMPOSE_DIR} && docker compose up -d --wait"
    die 1 "Docker Compose stack is not up."
fi

# Verify mariadb is responsive
if ! run_sql "SELECT 1;" &>/dev/null; then
    die 1 "Cannot connect to MariaDB inside '${CONTAINER}'. Check credentials and container health."
fi

info "Pre-flight checks passed."

# ---------------------------------------------------------------------------
# Step 2 — Drop and recreate the database
# ---------------------------------------------------------------------------
info "Dropping and recreating database '${DB}'..."

run_sql "DROP DATABASE IF EXISTS \`${DB}\`;" \
    || die 2 "Failed to drop database '${DB}'."

run_sql "CREATE DATABASE \`${DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;" \
    || die 2 "Failed to create database '${DB}'."

info "Database '${DB}' recreated."

# ---------------------------------------------------------------------------
# Step 3 — Restore the seed dump
# ---------------------------------------------------------------------------
info "Restoring seed dump (this may take 30-90 seconds)..."

# Stream: gunzip locally → pipe into docker exec mariadb
if ! gunzip -c "${SEED_FILE}" | docker exec -i "${CONTAINER}" \
        mariadb -u"${DB_USER}" -p"${DB_PASS}" "${DB}" 2>/dev/null; then
    die 2 "Failed to restore seed dump. Check container logs for details."
fi

info "Seed dump restored successfully."

# ---------------------------------------------------------------------------
# Step 4 — Sanity checks
# ---------------------------------------------------------------------------
info "Running sanity checks..."

check_count() {
    local table="$1"
    local expected="$2"
    local actual
    actual=$(get_count "${table}")

    if [[ "${actual}" -ne "${expected}" ]]; then
        die 3 "Row count mismatch for '${table}': expected ${expected}, got ${actual}."
    fi
    info "  ${table}: ${actual} rows  [OK]"
}

check_count patient_data       "${EXPECTED_PATIENTS}"
check_count lists              "${EXPECTED_LISTS}"
check_count prescriptions      "${EXPECTED_PRESCRIPTIONS}"
check_count form_encounter     "${EXPECTED_ENCOUNTERS}"
check_count procedure_result   "${EXPECTED_PROCEDURE_RESULTS}"

# ---------------------------------------------------------------------------
# Step 5 — Summary
# ---------------------------------------------------------------------------
PATIENT_COUNT=$(get_count patient_data)
PROBLEMS_COUNT=$(get_count lists)
MED_COUNT=$(get_count prescriptions)

echo ""
echo "========================================================"
echo "  Seed restore complete!"
echo "========================================================"
echo "  Patients    : ${PATIENT_COUNT}"
echo "  Problems    : ${PROBLEMS_COUNT}"
echo "  Medications : ${MED_COUNT}"
echo "  Encounters  : $(get_count form_encounter)"
echo "  Proc results: $(get_count procedure_result)"
echo ""
echo "  Login: admin / pass"
echo "  URL  : http://localhost:8300/"
echo "========================================================"
