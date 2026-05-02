#!/usr/bin/env bash
# deploy/langfuse/apply-ttl.sh — Apply 30-day TTL to Langfuse ClickHouse tables
#
# Langfuse self-hosted has no built-in retention policy; without a TTL the
# event tables (traces, observations, scores, event_log, blob_storage_file_log)
# grow unbounded. Run this after `docker compose up` for the Langfuse stack
# brings the clickhouse container up and migrations have completed.
#
# Idempotent: re-running just re-asserts the same TTL (no-op when already set).
#
# Usage:
#   bash deploy/langfuse/apply-ttl.sh
#   TTL_DAYS=7 bash deploy/langfuse/apply-ttl.sh   # override the default 30

set -euo pipefail

CONTAINER="${LANGFUSE_CLICKHOUSE_CONTAINER:-langfuse-clickhouse}"
TTL_DAYS="${TTL_DAYS:-30}"

if ! docker ps --format '{{.Names}}' | grep -q "^${CONTAINER}$"; then
    echo "[apply-ttl] ClickHouse container '${CONTAINER}' is not running — skipping TTL apply." >&2
    exit 0
fi

echo "[apply-ttl] Applying ${TTL_DAYS}-day TTL to Langfuse ClickHouse tables..."

docker exec "${CONTAINER}" clickhouse-client --multiquery --query "
ALTER TABLE default.traces                MODIFY TTL toDateTime(timestamp)  + INTERVAL ${TTL_DAYS} DAY DELETE;
ALTER TABLE default.observations          MODIFY TTL toDateTime(start_time) + INTERVAL ${TTL_DAYS} DAY DELETE;
ALTER TABLE default.scores                MODIFY TTL toDateTime(timestamp)  + INTERVAL ${TTL_DAYS} DAY DELETE;
ALTER TABLE default.event_log             MODIFY TTL toDateTime(created_at) + INTERVAL ${TTL_DAYS} DAY DELETE;
ALTER TABLE default.blob_storage_file_log MODIFY TTL toDateTime(created_at) + INTERVAL ${TTL_DAYS} DAY DELETE;
" >/dev/null 2>&1

echo "[apply-ttl] Done. Verify: docker exec ${CONTAINER} clickhouse-client --query \"SHOW CREATE TABLE default.traces\" | grep TTL"
