#!/usr/bin/env bash
# Type checks and tests the source against real Better Auth releases, in isolated copies.
# Usage: scripts/compat.sh [better-auth-version[+zod-version] ...]
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
# The oldest supported release (with the oldest supported zod), the pinned one, the beta.
versions=("$@")
[ $# -gt 0 ] || versions=("1.7.21+4.3.6" "1.7.31" "1.8.0-beta.13")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

run() {
  local better_auth=${1%%+*} zod=${1#*+} dir="$work/$1"
  mkdir "$dir"
  cp -r "$root"/{src,tests,docs,package.json,tsconfig.json} "$dir"
  cd "$dir"
  bun add --dev --exact "better-auth@$better_auth" >/dev/null 2>&1
  [ "$zod" = "$1" ] || bun add --exact "zod@$zod" >/dev/null 2>&1
  local actual
  actual=$(bun -e 'const v = async (p) => (await Bun.file(`node_modules/${p}/package.json`).json()).version;
    console.log(`better-auth ${await v("better-auth")}, better-call ${await v("better-call")}, zod ${await v("zod")}`)')
  echo "== $actual"
  bunx tsc --noEmit -p tsconfig.json
  echo "types ok"
  bun test tests 2>&1 | grep -E "^\(fail\)|^ *[0-9]+ (pass|fail)|^error"
  return "${PIPESTATUS[0]}"
}

declare -A pids
for version in "${versions[@]}"; do
  (set -e; run "$version") >"$work/$version.log" 2>&1 &
  pids[$version]=$!
done
failed=0
for version in "${versions[@]}"; do
  wait "${pids[$version]}" || { failed=1; echo "FAILED: $version"; }
  cat "$work/$version.log"
done
exit "$failed"
