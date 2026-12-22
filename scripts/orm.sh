#!/usr/bin/env bash
# Runs the integration suite through Drizzle and Prisma on PostgreSQL and MySQL. The ORMs are
# installed into an isolated copy, so they do not weigh on everyone's node_modules.
# Needs disposable servers: TEST_POSTGRES_URL (with a database), TEST_MYSQL_URL (without one).
set -euo pipefail
cd "$(dirname "$0")/.."
: "${TEST_POSTGRES_URL:?Set it to a disposable database}"
: "${TEST_MYSQL_URL:?Set it to a disposable server, without a database name}"
root=$PWD
work=$(mktemp -d)
suffix=helpdesk_test_$(date +%s)_$$
databases() { # CREATE or DROP; one database per ORM and server
  bun -e '
    const { Client } = require("pg");
    const mysql = require("mysql2/promise");
    const [action, suffix] = process.argv.slice(1);
    const pg = new Client({ connectionString: process.env.TEST_POSTGRES_URL });
    await pg.connect();
    const my = await mysql.createConnection(process.env.TEST_MYSQL_URL);
    for (const orm of ["drizzle", "prisma"]) {
      const name = `${action} DATABASE ${action === "DROP" ? "IF EXISTS " : ""}${orm}_${suffix}`;
      await pg.query(action === "DROP" ? `${name} WITH (FORCE)` : name);
      await my.query(name);
    }
    await pg.end();
    await my.end();' "$1" "$suffix"
}
cleanup() {
  databases DROP || echo "Could not drop the databases *_$suffix"
  rm -rf "$work"
}
trap cleanup EXIT

# The versions a result in docs/COMPATIBILITY.md refers to.
drizzle=0.45.4 drizzle_kit=0.31.11 prisma=7.10.1
better_auth=$(bun -p "require('./node_modules/better-auth/package.json').version")

cp -r "$root"/{src,tests,package.json,bun.lock,tsconfig.json} "$work"
cd "$work"
HUSKY=0 bun add --dev --exact --silent "auth@$better_auth" "drizzle-orm@$drizzle" \
  "drizzle-kit@$drizzle_kit" "prisma@$prisma" "@prisma/client@$prisma" \
  "@prisma/adapter-pg@$prisma" "@prisma/adapter-mariadb@$prisma"

databases CREATE
with_database() { bun -p 'const u = new URL(process.argv[1]); u.pathname = process.argv[2]; u.href' "$1" "$2"; }
export DRIZZLE_PG_URL DRIZZLE_MYSQL_URL PRISMA_PG_URL PRISMA_MYSQL_URL
DRIZZLE_PG_URL=$(with_database "$TEST_POSTGRES_URL" "drizzle_$suffix")
DRIZZLE_MYSQL_URL=$(with_database "$TEST_MYSQL_URL" "drizzle_$suffix")
PRISMA_PG_URL=$(with_database "$TEST_POSTGRES_URL" "prisma_$suffix")
PRISMA_MYSQL_URL=$(with_database "$TEST_MYSQL_URL" "prisma_$suffix")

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
