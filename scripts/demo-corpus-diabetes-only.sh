#!/usr/bin/env bash
# Q5 Part C — demo corpus reduction.
#
# Reduces the RAG corpus to ada-2026-glycemic-targets-paraphrase.md only.
# Idempotent: backs up the full corpus to agent/rag/corpus.full/ on first
# run; subsequent runs are a no-op for files already moved. After running,
# rag.chunks holds only diabetes-guideline chunks (~5–10 instead of ~56).
#
# Reverse with scripts/demo-corpus-restore.sh.
#
# Required env: RAG_PG_URL (Postgres connection string for the rag DB).
# Source /etc/agentforge/copilot.env first if running outside the agent
# container.
#
# DO NOT run this from the test suite — it mutates the live corpus DB.
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ ! -d agent/rag/corpus.full ]]; then
    cp -r agent/rag/corpus agent/rag/corpus.full
fi

# Move every non-ADA guideline out of the active corpus directory. The
# `case` glob matches any filename starting with `ada-2026-`; everything
# else goes to corpus.full/ (already a backup, so this is just removing
# the active copy). 2>/dev/null suppresses "already moved" errors on
# repeat runs so the script stays idempotent.
for f in agent/rag/corpus/*.md; do
    case "$(basename "$f")" in
        ada-2026-*) ;;  # keep
        *) mv "$f" agent/rag/corpus.full/ 2>/dev/null || true ;;
    esac
done

if [[ -z "${RAG_PG_URL:-}" ]]; then
    echo "RAG_PG_URL not set; source /etc/agentforge/copilot.env first" >&2
    exit 1
fi

psql "$RAG_PG_URL" -c "TRUNCATE TABLE rag.chunks;"

cd agent
node --experimental-strip-types --no-warnings scripts/rag-build.ts

psql "$RAG_PG_URL" -c "SELECT guideline_id, COUNT(*) FROM rag.chunks GROUP BY guideline_id;"
