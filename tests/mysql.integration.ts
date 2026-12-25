import { afterAll, expect, test } from "bun:test";
import { getMigrations } from "better-auth/db/migration";
import { createPool } from "mysql2/promise";
import { deadlockTest } from "./deadlock.js";
import { deletedUsersTest, type Sql } from "./deleted-users.js";
import { integrationOptions, organizationOptions } from "./integration-options.js";
import { integrationSuite } from "./integration-suite.js";
import { organizationSuite } from "./organization-suite.js";
import { CLEANUP, tokenCleanupTest } from "./token-cleanup.js";
import { waitsTest } from "./waits.js";

// Needs a server, like postgres.integration.ts. Works in its own databases.
const uri = process.env.TEST_MYSQL_URL;
if (!uri) throw new Error("Set TEST_MYSQL_URL to a disposable server, without a database name");
const server = createPool({ uri });
const cleanup: (() => Promise<unknown>)[] = [];
afterAll(async () => {
  for (const step of cleanup) await step();
  await server.end();
});

for (const generateId of [undefined, "serial"] as const) {
  const name = `helpdesk_test_waits_${generateId ?? "default"}_${Date.now()}`;
  await server.query(`CREATE DATABASE ${name}`);
  const holder = createPool({ uri, database: name, timezone: "Z" });
  const others = createPool({ uri, database: name, timezone: "Z" });
  others.on("connection", (connection) => {
    connection.query("SET SESSION innodb_lock_wait_timeout = 1");
  });
  cleanup.push(
    () => holder.end(),
    () => others.end(),
    () => server.query(`DROP DATABASE ${name}`),
  );
  await (await getMigrations(integrationOptions(holder, {}, generateId))).runMigrations();
  const query = async (text: string) =>
    (await holder.query(text))[0] as unknown as Record<string, unknown>[];
  waitsTest(`MySQL, ${generateId ?? "default"} ids`, { holder, others, query }, generateId);
  // Ascending ids of messages follow those of tickets, so there is nothing to collide.
  if (!generateId) deadlockTest("MySQL", holder);
}

// A database of its own: it looks for deleted users everywhere, and adds foreign keys.
for (const generateId of [undefined, "serial"] as const) {
  const name = `helpdesk_test_users_${generateId ?? "default"}_${Date.now()}`;
  await server.query(`CREATE DATABASE ${name}`);
  const pool = createPool({ uri, database: name, timezone: "Z" });
  // Settings of a session must reach the statements after them.
  const single = createPool({ uri, database: name, timezone: "Z", connectionLimit: 1 });
  cleanup.push(
    () => pool.end(),
    () => single.end(),
    () => server.query(`DROP DATABASE ${name}`),
  );
  await (await getMigrations(integrationOptions(pool, {}, generateId))).runMigrations();
  const run: Sql["run"] = async (text, values = []) => {
    const [result] = await single.query(text, values);
    return { rows: Array.isArray(result) ? (result as Record<string, unknown>[]) : [] };
  };
  deletedUsersTest(
    `MySQL, ${generateId ?? "default"} ids`,
    pool,
    { kind: "mysql", run },
    generateId,
  );
}

for (const generateId of [undefined, "serial"] as const) {
  const name = `helpdesk_test_${generateId ?? "default"}_${Date.now()}`;
  await server.query(`CREATE DATABASE ${name}`);
  const pool = createPool({ uri, database: name, timezone: "Z" });
  cleanup.push(
    () => pool.end(),
    () => server.query(`DROP DATABASE ${name}`),
  );
  const options = organizationOptions(pool, {}, generateId);
  await (await getMigrations(options)).runMigrations();
  integrationSuite(`MySQL, ${generateId ?? "default"} ids`, pool, generateId);
  organizationSuite(`MySQL, ${generateId ?? "default"} ids`, pool, generateId);
  tokenCleanupTest(
    `MySQL, ${generateId ?? "default"} ids`,
    pool,
    () => pool.query(CLEANUP),
    generateId,
  );

  test(`nothing remains to migrate with ${generateId ?? "default"} ids`, async () => {
    const pending = await getMigrations(options);
    expect([pending.toBeCreated, pending.toBeAdded, pending.toBeAddedIndexes]).toEqual([
      [],
      [],
      [],
    ]);
  });
}
