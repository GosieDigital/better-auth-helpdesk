import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import type { BetterAuthOptions } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { createPool } from "mysql2/promise";
import { Pool } from "pg";
import { multiTenant, type Version } from "./options.js";
import { fill, verify } from "./suite.js";

// Better Auth's own migration. Run by scripts/upgrade.sh.
const pg = new Pool({ connectionString: process.env.NATIVE_PG_URL });
const mysql = createPool({ uri: process.env.NATIVE_MYSQL_URL, timezone: "Z" });
afterAll(() => Promise.all([pg.end(), mysql.end()]));

const databases: [string, BetterAuthOptions["database"]][] = [
  ["SQLite", new Database(":memory:") as unknown as BetterAuthOptions["database"]],
  ["PostgreSQL", pg],
  ["MySQL", mysql],
];
for (const [name, database] of databases) {
  test(`${name}: a database of the published version is upgraded`, async () => {
    const migrations = (version: Version) => getMigrations(multiTenant(version, database));
    await (await migrations("published")).runMigrations();
    const before = await fill(() => database);
    await (await migrations("current")).runMigrations();
    const pending = await migrations("current");
    expect([pending.toBeCreated, pending.toBeAdded, pending.toBeAddedIndexes]).toEqual([
      [],
      [],
      [],
    ]);
    await verify(() => database, before);
  }, 60_000);
}
