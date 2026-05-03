FROM redis:7-alpine

EXPOSE 6379

# REDIS_PASSWORD is provided by Railway env; entrypoint expands it.
ENTRYPOINT ["sh", "-c", "exec redis-server --requirepass \"$REDIS_PASSWORD\" --appendonly yes"]
