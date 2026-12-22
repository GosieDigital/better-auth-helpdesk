#!/usr/bin/env bash
# Installs the packed tarball the way users do and runs it: npm on Node.js, and pnpm
# without hoisting, where an undeclared dependency cannot resolve by accident.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

bun run build
bun pm pack --destination "$work" --ignore-scripts --quiet >/dev/null
tarball=$(echo "$work"/*.tgz)
better_auth=$(node -p "require('./node_modules/better-auth/package.json').version")
typescript=$(node -p "require('./node_modules/typescript/package.json').version")

node_smoke() {
  mkdir "$work/npm" && cd "$work/npm"
  echo '{"private":true,"type":"module"}' >package.json
  npm install --silent --no-audit --no-fund "$tarball" "better-auth@$better_auth"
  cp "$root/tests/package/run.mjs" .
  node --no-warnings run.mjs
  copies=$(find . -type d -path '*/node_modules/better-call' | wc -l)
  [ "$copies" = 1 ] || { echo "npm installed $copies copies of better-call"; exit 1; }
}

strict_types() {
  mkdir "$work/pnpm" && cd "$work/pnpm"
  echo '{"private":true,"type":"module"}' >package.json
  printf 'hoist: false\nshamefullyHoist: false\n' >pnpm-workspace.yaml
  pnpm add --silent "$tarball" "better-auth@$better_auth" "typescript@$typescript"
  cp "$root/tests/package/types.ts" .
  for resolution in nodenext bundler; do
    module=$([ "$resolution" = bundler ] && echo esnext || echo nodenext)
    pnpm exec tsc --noEmit --strict --target es2022 --lib es2022,dom \
      --module "$module" --moduleResolution "$resolution" --skipLibCheck types.ts
    echo "Types resolve with moduleResolution=$resolution and no hoisting"
  done
}

node_smoke & node_pid=$!
strict_types & types_pid=$!
wait "$node_pid"
wait "$types_pid"
