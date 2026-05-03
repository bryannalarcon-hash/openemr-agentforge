FROM minio/minio:latest

EXPOSE 9000 9001

# Start minio in background, wait for it, create buckets, then wait for minio.
# When minio dies (signal), the script exits.
ENTRYPOINT []
CMD ["sh", "-c", "\
  set -e; \
  minio server /data --console-address :9001 & \
  MINIO_PID=$!; \
  echo 'waiting for minio to be ready...'; \
  until mc alias set local http://127.0.0.1:9000 \"$MINIO_ROOT_USER\" \"$MINIO_ROOT_PASSWORD\" 2>/dev/null; do sleep 2; done; \
  echo 'creating buckets...'; \
  mc mb --ignore-existing local/langfuse; \
  mc mb --ignore-existing local/langfuse-media; \
  echo 'buckets ready'; \
  wait $MINIO_PID \
"]
