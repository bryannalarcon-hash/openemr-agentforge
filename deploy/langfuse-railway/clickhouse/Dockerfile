# Langfuse v3 ClickHouse — Railway-bound build with memory + log-TTL caps.
#
# Why a Dockerfile instead of using the upstream image directly:
#   - Railway services sourced from "Image" do not honor start-command
#     overrides for entrypoint-script images (RAILWAY.md Known Issue #16).
#   - We need to bake in /etc/clickhouse-server/config.d/99-railway-limits.xml
#     because ClickHouse in a container reads the host's /proc/meminfo
#     (386 GB) instead of the cgroup limit (8 GB) and auto-sizes caches
#     against the host RAM. Without the override, cache sizes alone exceed
#     the container ceiling and the process climbs toward OOM-kill.
#
# Deploy via the same `--path-as-root` pattern as deploy/langfuse-railway/{redis,minio}:
#   cd deploy/langfuse-railway/clickhouse
#   railway up . --service langfuse-clickhouse --path-as-root --detach
# (After first switching the service source IMAGE -> Dockerfile-build via
#  the Railway agent if the dashboard CLI doesn't expose it.)
FROM clickhouse/clickhouse-server:24.3-alpine

COPY 99-railway-limits.xml /etc/clickhouse-server/config.d/99-railway-limits.xml
