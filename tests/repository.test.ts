import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { betterAuth, type DBAdapter } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { getMigrations } from "better-auth/db/migration";
import { helpdesk } from "../src/index.js";
import { createBetterAuthRepository } from "../src/repositories/better-auth.js";
import { adapterOf, BASE_URL, createAuth } from "./harness.js";
import { organizationOptions } from "./integration-options.js";
import { integrationSuite } from "./integration-suite.js";
import { organizationSuite } from "./organization-suite.js";
import { repositoryContract } from "./repository-contract.js";
import { CLEANUP, tokenCleanupTest } from "./token-cleanup.js";

const sqlite = new Database(":memory:");
await (await getMigrations(organizationOptions(sqlite))).runMigrations();
integrationSuite("SQLite", sqlite);
organizationSuite("SQLite", sqlite);
tokenCleanupTest("SQLite", sqlite, () => sqlite.run(CLEANUP));

// Serial ids exercise the id conversion that foreign keys and cursors depend on.
repositoryContract("SQLite with serial ids", async () => {
  // The plugin refuses this combination because of id reuse, so use only its tables.
  const auth = betterAuth({
    baseURL: BASE_URL,
    database: new Database(":memory:"),
    advanced: { database: { generateId: "serial" } },
    plugins: [{ id: "tables", schema: helpdesk().schema }],
  });
  await (await getMigrations(auth.options)).runMigrations();
  return createBetterAuthRepository((await auth.$context).adapter as unknown as DBAdapter);
});

describe("transaction capability", () => {
  test("is reported as false when the adapter only runs sequentially", async () => {
    const adapter = await adapterOf(await createAuth());
    const sequential = {
      ...adapter,
      options: {
        ...adapter.options,
        adapterConfig: { ...adapter.options?.adapterConfig, transaction: false },
      },
    } as DBAdapter;
    expect(createBetterAuthRepository(sequential).capabilities.transactions).toBe(false);
  });

  test("is true for the memory adapter", async () => {
    const adapter = memoryAdapter({})({});
    expect(createBetterAuthRepository(adapter).capabilities.transactions).toBe(true);
  });
});
