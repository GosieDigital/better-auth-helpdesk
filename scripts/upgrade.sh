#!/usr/bin/env bash
# Upgrades databases that a published version created and filled: with Better Auth's own migration
# on SQLite, PostgreSQL and MySQL, and with the ones that Drizzle and Prisma generate. Also checks
# what docs/UPGRADING.md says about databases that this version creates, and about a migration that
# was interrupted.
# Needs the same servers as orm.sh. Usage: upgrade.sh [version]; all of them without one.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ $# -eq 0 ]; then
  for version in 0.0.2 0.0.3; do bash scripts/upgrade.sh "$version"; done
  exit
fi
extra_databases=(native fresh)
source scripts/orm-lib.sh

export PUBLISHED_VERSION=$1
published=$1
bun add --dev --exact --silent "helpdesk-published@npm:@gosiedigital/better-auth-helpdesk@$published"
export NATIVE_PG_URL NATIVE_MYSQL_URL
NATIVE_PG_URL=$(with_database "$TEST_POSTGRES_URL" "native_$suffix")
NATIVE_MYSQL_URL=$(with_database "$TEST_MYSQL_URL" "native_$suffix")
export FRESH_PG_URL FRESH_MYSQL_URL
FRESH_PG_URL=$(with_database "$TEST_POSTGRES_URL" "fresh_$suffix")
FRESH_MYSQL_URL=$(with_database "$TEST_MYSQL_URL" "fresh_$suffix")

out=tests/upgrade/generated
mkdir -p "$out"
generate() { # published|current target output
  UPGRADE_FROM=$1 ORM_TARGET=$2 bunx auth generate --config tests/upgrade/generate.ts \
    --output "$3" --yes
  test -s "$3"
}

# What `drizzle-kit generate` writes for the difference, applied by `drizzle-kit migrate`.
drizzle_step() { # published|current provider dialect url
  generate "$1" "drizzle:$2" "$out/$1-$2.ts"
  bunx drizzle-kit generate --dialect "$3" --schema "$out/$1-$2.ts" --out "$out/drizzle-$2" --name "$1"
  local config=$out/drizzle-$2.config.ts
  echo "export default { dialect: '$3', out: '$out/drizzle-$2', dbCredentials: { url: '$4' } };" >"$config"
  bunx drizzle-kit migrate --config "$config"
}
run_drizzle() {
  drizzle_step published pg postgresql "$DRIZZLE_PG_URL"
  drizzle_step published mysql mysql "$DRIZZLE_MYSQL_URL"
  UPGRADE_STEP=before bun test ./tests/upgrade/drizzle.integration.ts
  drizzle_step current pg postgresql "$DRIZZLE_PG_URL"
  drizzle_step current mysql mysql "$DRIZZLE_MYSQL_URL"
  # Again: there must be nothing left to generate or to apply.
  local files
  files=$(ls "$out"/drizzle-{pg,mysql}/*.sql)
  drizzle_step current pg postgresql "$DRIZZLE_PG_URL"
  drizzle_step current mysql mysql "$DRIZZLE_MYSQL_URL"
  [ "$files" = "$(ls "$out"/drizzle-{pg,mysql}/*.sql)" ] || { echo "Not idempotent"; exit 1; }
  UPGRADE_STEP=after bun test ./tests/upgrade/drizzle.integration.ts
}

# What `prisma migrate` writes for the difference. MySQL is not supported with Prisma.
prisma_step() { # published|current
  local dir=$out/prisma-$1 from=(--from-empty)
  mkdir -p "$dir"
  generate "$1" prisma:postgresql "$dir/schema.prisma"
  sed -i 's|provider = "prisma-client"|&\n  output = "./client"|' "$dir/schema.prisma"
  bunx prisma generate --schema "$dir/schema.prisma"
  [ "$1" = published ] || from=(--from-schema "$out/prisma-published/schema.prisma")
  # Even a comparison of two files needs a data source.
  echo "export default { schema: '$dir/schema.prisma', datasource: { url: '$PRISMA_PG_URL' } };" >prisma.config.ts
  bunx prisma migrate diff "${from[@]}" --to-schema "$dir/schema.prisma" --script >"$dir/step.sql"
  test -s "$dir/step.sql" || { echo "Empty diff"; exit 1; }
  bunx prisma db execute --file "$dir/step.sql"
}
run_prisma() {
  prisma_step published
  UPGRADE_STEP=before bun test ./tests/upgrade/prisma.integration.ts
  prisma_step current
  UPGRADE_STEP=after bun test ./tests/upgrade/prisma.integration.ts
  bunx prisma migrate diff --from-config-datasource --exit-code \
    --to-schema "$out/prisma-current/schema.prisma"
}
run_native() { bun test ./tests/upgrade/native.integration.ts; }

declare -A pids
for target in native drizzle prisma; do
  (set -e; "run_$target") >"$target.log" 2>&1 &
  pids[$target]=$!
done
failed=0
for target in native drizzle prisma; do
  if wait "${pids[$target]}"; then
    echo "== $target: upgraded from $published"
    grep -E "^\(pass\)|^ *[0-9]+ (pass|fail)" "$target.log"
  else
    failed=1
    echo "FAILED: $target"
    cat "$target.log"
  fi
done
[ "$failed" = 0 ] || exit 1
# Only from the version before this one: with it, a migration is nothing but the new indexes.
if [ "$published" = 0.0.3 ]; then bun tests/upgrade/interrupted.ts; fi
