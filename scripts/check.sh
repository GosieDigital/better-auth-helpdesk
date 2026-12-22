#!/usr/bin/env bash
# The fast checks: run before every commit. CI runs the same script, plus the slower
# suites (test:compat, test:package, test:postgres).
set -euo pipefail
cd "$(dirname "$0")/.."

pids=()
bun run lint & pids+=($!)
bun run typecheck & pids+=($!)
bun run test & pids+=($!)
(bun run build && bun run size) & pids+=($!)

failed=0
for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
[ "$failed" = 0 ] && echo "All checks passed" || { echo "Checks failed"; exit 1; }
