import { afterAll, expect, test } from "bun:test";
import { getMigrations } from "better-auth/db/migration";
import { createPool } from "mysql2/promise";
import { organizationOptions } from "./integration-options.js";
import { integrationSuite } from "./integration-suite.js";
import { organizationSuite } from "./organization-suite.js";
import { CLEANUP, tokenCleanupTest } from "./token-cleanup.js";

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
