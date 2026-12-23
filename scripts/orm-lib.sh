# Shared by orm.sh and upgrade.sh, which run it with `source` from the root of the repository.
# Copies the project to $work, installs the ORMs there, and creates one database per ORM and
# server. The ORMs do not weigh on everyone's node_modules that way.
# Before: extra_databases=(names of further databases).
: "${TEST_POSTGRES_URL:?Set it to a disposable database}"
: "${TEST_MYSQL_URL:?Set it to a disposable server, without a database name}"
root=$PWD
work=$(mktemp -d)
suffix=helpdesk_test_$(date +%s)_$$
databases() { # CREATE or DROP; one database per name and server
  bun -e '
    const { Client } = require("pg");
    const mysql = require("mysql2/promise");
    const [action, suffix, ...names] = process.argv.slice(1);
    const pg = new Client({ connectionString: process.env.TEST_POSTGRES_URL });
    await pg.connect();
    const my = await mysql.createConnection(process.env.TEST_MYSQL_URL);
    for (const prefix of names) {
      const name = `${action} DATABASE ${action === "DROP" ? "IF EXISTS " : ""}${prefix}_${suffix}`;
      await pg.query(action === "DROP" ? `${name} WITH (FORCE)` : name);
      await my.query(name);
    }
    await pg.end();
    await my.end();' "$1" "$suffix" drizzle prisma "${extra_databases[@]}"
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
