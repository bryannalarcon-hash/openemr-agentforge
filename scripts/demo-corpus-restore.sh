#!/usr/bin/env bash
# Q5 Part C — undo demo-corpus-diabetes-only.sh.
#
# Restores the full 9-guideline corpus from agent/rag/corpus.full/ and
# rebuilds the rag.chunks index. Idempotent: a no-op when corpus.full/
# does not exist (e.g., running this without ever running the reduction
# script first).
#
# Required env: RAG_PG_URL (Postgres connection string for the rag DB).
# Source /etc/agentforge/copilot.env first if running outside the agent
# container.
#
# DO NOT run this from the test suite — it mutates the live corpus DB.
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ ! -d agent/rag/corpus.full ]]; then
    echo "agent/rag/corpus.full/ not found — nothing to restore" >&2
    exit 0
fi

# Move every backed-up file back into the active corpus directory.
# Move-if-source-exists pattern keeps the script idempotent: a partial
# state (some files already restored, some not) collapses to "everything
# in corpus/" without erroring on the already-restored files.
for f in agent/rag/corpus.full/*.md; do
    [[ -f "$f" ]] || continue
    mv "$f" agent/rag/corpus/ 2>/dev/null || true
done

# Remove the (now-empty) backup directory so a future demo-reduce run
# triggers a fresh backup.
rmdir agent/rag/corpus.full 2>/dev/null || true

if [[ -z "${RAG_PG_URL:-}" ]]; then
    echo "RAG_PG_URL not set; source /etc/agentforge/copilot.env first" >&2
    exit 1
fi

psql "$RAG_PG_URL" -c "TRUNCATE TABLE rag.chunks;"

cd agent
node --experimental-strip-types --no-warnings scripts/rag-build.ts

psql "$RAG_PG_URL" -c "SELECT guideline_id, COUNT(*) FROM rag.chunks GROUP BY guideline_id;"
