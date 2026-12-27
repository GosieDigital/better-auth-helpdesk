#!/usr/bin/env bash
# Deletions and merges against everything that can come in between, in every order of their steps,
# and processes that are killed. Runs on each server whose URL is set, one after the other.
# Usage: races.sh [default|serial]
set -euo pipefail
cd "$(dirname "$0")/.."
ids=${1:-default}
[ -n "${TEST_POSTGRES_URL:-}${TEST_MYSQL_URL:-}" ] || {
  echo "Set TEST_POSTGRES_URL or TEST_MYSQL_URL to a disposable server"
  exit 1
}
if [ -n "${TEST_POSTGRES_URL:-}" ]; then
  bun tests/races/contacts.ts postgres "$ids"
  for keys in keys no-keys; do
    bun tests/races/accounts.ts postgres "$ids" "$keys"
    bun tests/races/killed.ts postgres "$keys"
  done
fi
if [ -n "${TEST_MYSQL_URL:-}" ]; then
  bun tests/races/contacts.ts mysql "$ids"
  RACE_KEYS=1 bun tests/races/contacts.ts mysql "$ids" \
    "erase-late reply c,erase-late answer c,erase-late conversation c,erase-late file c,erase-late token c,erase-mixed answer c,erase-mixed conversation c"
  for keys in keys no-keys; do bun tests/races/accounts.ts mysql "$ids" "$keys"; done
  bun tests/races/killed.ts mysql
fi
