import { Database } from "bun:sqlite";
import { afterAll, expect, test } from "bun:test";
import type { BetterAuthOptions } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { createPool } from "mysql2/promise";
import { Pool } from "pg";
import { multiTenant, NEW_INDEXES, type Version } from "./options.js";
import { fill, verify, verifyFresh } from "./suite.js";

// Better Auth's own migration. Run by scripts/upgrade.sh.
const pg = new Pool({ connectionString: process.env.NATIVE_PG_URL });
const mysql = createPool({ uri: process.env.NATIVE_MYSQL_URL, timezone: "Z" });
const freshPg = new Pool({ connectionString: process.env.FRESH_PG_URL });
const freshMysql = createPool({ uri: process.env.FRESH_MYSQL_URL, timezone: "Z" });
afterAll(() => Promise.all([pg, mysql, freshPg, freshMysql].map((pool) => pool.end())));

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
    const planned = await migrations("current");
    if (process.env.PUBLISHED_VERSION === "0.0.3") {
      expect([planned.toBeCreated, planned.toBeAdded]).toEqual([[], []]);
      expect(planned.toBeAddedIndexes.map(({ name }) => name).sort()).toEqual(NEW_INDEXES);
    }
    await planned.runMigrations();
    const pending = await migrations("current");
    expect([pending.toBeCreated, pending.toBeAdded, pending.toBeAddedIndexes]).toEqual([
      [],
      [],
      [],
    ]);
    await verify(() => database, before);
  }, 60_000);
}

// The SQL of docs/UPGRADING.md. SQLite cannot change the default of a column.
const fresh: [string, BetterAuthOptions["database"], (() => Promise<unknown>)?][] = [
  ["SQLite", new Database(":memory:") as unknown as BetterAuthOptions["database"]],
  [
    "PostgreSQL",
    freshPg,
    () => freshPg.query('ALTER TABLE "helpdeskContact" ALTER COLUMN "version" SET DEFAULT 0'),
  ],
  [
    "MySQL",
    freshMysql,
    () => freshMysql.query("ALTER TABLE `helpdeskContact` ALTER COLUMN `version` SET DEFAULT 0"),
  ],
];
for (const [name, database, setDefault] of fresh) {
  test(`${name}: a database that this version creates`, async () => {
    const migrations = () => getMigrations(multiTenant("current", database));
    await (await migrations()).runMigrations();
    await verifyFresh(() => database, setDefault);
    const pending = await migrations();
    expect([pending.toBeCreated, pending.toBeAdded]).toEqual([[], []]);
  }, 60_000);
}
