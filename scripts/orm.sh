#!/usr/bin/env bash
# Runs the integration suite through Drizzle and Prisma on PostgreSQL and MySQL, in an isolated
# copy. Needs disposable servers: TEST_POSTGRES_URL (with a database), TEST_MYSQL_URL (without one).
set -euo pipefail
cd "$(dirname "$0")/.."
extra_databases=()
source scripts/orm-lib.sh

generated=tests/orm/generated
mkdir -p "$generated"

drizzle_schema() { # provider dialect url
  local schema=$generated/drizzle-$1.ts
  ORM_TARGET=drizzle:$1 bunx auth generate --config tests/orm/generate.ts --output "$schema" --yes
  test -s "$schema"
  bunx drizzle-kit push --dialect "$2" --schema "$schema" --url "$3" --force
}
prisma_schema() { # provider url
  local dir=$generated/prisma-$1
  mkdir -p "$dir"
  ORM_TARGET=prisma:$1 bunx auth generate --config tests/orm/generate.ts \
    --output "$dir/schema.prisma" --yes
  sed -i 's|provider = "prisma-client"|&\n  output = "./client"|' "$dir/schema.prisma"
  bunx prisma generate --schema "$dir/schema.prisma"
  bunx prisma db push --schema "$dir/schema.prisma" --url "$2"
}
run() { # orm
  set -e
  if [ "$1" = drizzle ]; then
    drizzle_schema pg postgresql "$DRIZZLE_PG_URL"
    drizzle_schema mysql mysql "$DRIZZLE_MYSQL_URL"
  else
    prisma_schema postgresql "$PRISMA_PG_URL"
    prisma_schema mysql "$PRISMA_MYSQL_URL"
  fi >"$1.setup.log" 2>&1
  bun test "./tests/orm/$1.integration.ts"
}

declare -A pids
for orm in drizzle prisma; do
  (run "$orm") >"$orm.log" 2>&1 &
  pids[$orm]=$!
done
failed=0
for orm in drizzle prisma; do
  wait "${pids[$orm]}" || { failed=1; echo "FAILED: $orm"; cat "$orm.setup.log"; }
  cat "$orm.log"
done
exit "$failed"
