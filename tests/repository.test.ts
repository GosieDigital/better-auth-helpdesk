import { describe, expect, test } from "bun:test";
import type { DBAdapter } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createBetterAuthRepository } from "../src/repositories/better-auth.js";
import { adapterOf, createAuth, repositoryOf } from "./harness.js";
import { repositoryContract } from "./repository-contract.js";

repositoryContract("SQLite", async () => {
  return repositoryOf(await createAuth());
});

// Serial ids exercise the id conversion that foreign keys and cursors depend on.
repositoryContract("SQLite with serial ids", async () => {
  return repositoryOf(await createAuth({}, { advanced: { database: { generateId: "serial" } } }));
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
