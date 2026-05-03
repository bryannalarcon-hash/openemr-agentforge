#!/usr/bin/env bash
# tests/eval/run-all.sh — run every eval suite, never short-circuit on the
# first failure. Prints a per-suite summary at the end + exits non-zero
# if any suite failed.
#
# Replaces the old `npm run eval:all` chain that used `&&` — that bailed
# at the first `verify` failure and never ran the 8 downstream suites.

set -u

SUITES=(types demo knowledge cache verify observability tools fhir http prewarm orchestrator trace-shape e2e)
declare -A RESULTS

for suite in "${SUITES[@]}"; do
    echo
    echo "=== eval:$suite ==="
    if npm run --silent "eval:$suite" 2>&1; then
        RESULTS[$suite]=ok
    else
        RESULTS[$suite]=fail
    fi
done

echo
echo "============================================================"
echo "  EVAL SUMMARY"
echo "============================================================"
fail_count=0
for suite in "${SUITES[@]}"; do
    status=${RESULTS[$suite]}
    if [ "$status" = "ok" ]; then
        printf "  %-15s OK\n" "$suite"
    else
        printf "  %-15s FAIL\n" "$suite"
        fail_count=$((fail_count + 1))
    fi
done
echo "============================================================"
echo "  $fail_count of ${#SUITES[@]} suites failed"
echo "============================================================"

[ $fail_count -eq 0 ]
