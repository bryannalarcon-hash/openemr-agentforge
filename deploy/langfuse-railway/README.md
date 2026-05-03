# Langfuse v3 on Railway — thin Dockerfile wrappers

Railway's "Docker Image" source type does not pass `startCommand` args
correctly to images whose `ENTRYPOINT` does `exec "$@"` (e.g.
`minio/minio:latest`, `redis:7-alpine`). The full string lands as a single
fused argument, so the entrypoint runs e.g. `minio "server /data ..."`
which prints `--help` and exits.

The fix used in production: put a tiny Dockerfile here that wraps the
upstream image, clears `ENTRYPOINT`, and bakes `CMD` directly. Then deploy
via:

```bash
cd deploy/langfuse-railway/<service>
railway up . --service <service-name> --path-as-root --detach
```

The `--path-as-root` flag is **required** — without it, `railway up` from a
subdirectory of a linked Railway project uploads the *project root* (which
matches the openemr `Dockerfile`) and deploys the wrong app into the
service.

## Services

| Subdir | Service | Notes |
|---|---|---|
| `minio/` | `langfuse-minio` | Bakes bucket-bootstrap (`langfuse`, `langfuse-media`) into CMD via background `minio server` + `mc mb`. |
| `redis/` | `langfuse-redis` | Reads `REDIS_PASSWORD` env at start and applies `--requirepass`. |

ClickHouse and the langfuse web/worker services run from upstream images
directly with no wrapper — their entrypoints accept env-var configuration
and don't need CMD overrides.

## Why not host these on Docker Hub?

Could be done, but adds a publish step and credentials to manage. The
Railway build cache makes the per-deploy cost <30s, so the wrappers stay
in-repo for now.
