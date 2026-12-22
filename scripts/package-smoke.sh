#!/usr/bin/env bash
# Installs the packed tarball the way users do, with every package manager and Better Auth
# version we name in docs/COMPATIBILITY.md, then runs it and compiles against it.
# pnpm does not hoist here, so an undeclared dependency cannot resolve by accident.
# Usage: scripts/package-smoke.sh [better-auth-version ...]
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
versions=("$@")
[ $# -gt 0 ] || versions=("1.7.31" "1.8.0-beta.13")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

bun run build
bun pm pack --destination "$work" --ignore-scripts --quiet >/dev/null
tarball=$(echo "$work"/*.tgz)

# Hoisting could hide it if our code needed a package that it only names in its types.
imports=$(grep -hoE '(from ?|import ?\(?)"[^"]+"' dist/*.js | grep -oE '"[^"]+"' | sort -u | tr -d '"' | tr '\n' ' ')
[ "$imports" = "better-auth better-auth/api better-auth/db zod " ] || {
  echo "Unexpected runtime imports: $imports"
  exit 1
}

smoke() { # manager version
  local dir="$work/$1-$2" packages=("$tarball" "better-auth@$2") module copies
  mkdir "$dir" && cd "$dir"
  echo '{"private":true,"type":"module"}' >package.json
  case $1 in
    npm) npm install --silent --no-audit --no-fund "${packages[@]}" ;;
    bun) bun add --silent "${packages[@]}" ;;
    pnpm)
      printf 'hoist: false\nshamefullyHoist: false\n' >pnpm-workspace.yaml
      pnpm add --silent "${packages[@]}"
      ;;
  esac
  cp "$root"/tests/package/{run.mjs,types.ts} .
  node --no-warnings run.mjs
  [ "$1" != bun ] || bun run.mjs
  for resolution in nodenext bundler; do
    module=$([ "$resolution" = bundler ] && echo esnext || echo nodenext)
    "$root/node_modules/.bin/tsc" --noEmit --strict --target es2022 --lib es2022,dom --types "" \
      --module "$module" --moduleResolution "$resolution" --skipLibCheck types.ts
  done
  copies=$(find . -type d -path '*/node_modules/better-call' | wc -l)
  [ "$copies" = 1 ] || { echo "$copies copies of better-call"; return 1; }
  echo "types resolve, one copy of better-call"
}

declare -A pids
for version in "${versions[@]}"; do
  for manager in npm bun pnpm; do
    (set -e; smoke "$manager" "$version") >"$work/$manager-$version.log" 2>&1 &
    pids[$manager-$version]=$!
  done
done
failed=0
for version in "${versions[@]}"; do
  for manager in npm bun pnpm; do
    wait "${pids[$manager-$version]}" || { failed=1; echo "FAILED:"; }
    echo "== $manager, better-auth $version"
    cat "$work/$manager-$version.log"
  done
done
exit "$failed"
