import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { betterAuth, type DBAdapter } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { getMigrations } from "better-auth/db/migration";
import { type HelpdeskScope, helpdesk } from "../src/index.js";
import { helpdeskSchema } from "../src/plugin/schema.js";
import { createBetterAuthRepository } from "../src/repositories/better-auth.js";
import { deletedUsersTest } from "./deleted-users.js";
import { adapterOf, BASE_URL, createAuth } from "./harness.js";
import { integrationOptions, organizationOptions } from "./integration-options.js";
import { integrationSuite } from "./integration-suite.js";
import { organizationSuite } from "./organization-suite.js";
import { repositoryContract } from "./repository-contract.js";
import { CLEANUP, tokenCleanupTest } from "./token-cleanup.js";

const sqlite = new Database(":memory:");
await (await getMigrations(organizationOptions(sqlite))).runMigrations();
integrationSuite("SQLite", sqlite);
organizationSuite("SQLite", sqlite);
tokenCleanupTest("SQLite", sqlite, () => sqlite.run(CLEANUP));

// `bun:sqlite` does not enforce foreign keys unless it is told to.
const users = new Database(":memory:");
await (await getMigrations(integrationOptions(users))).runMigrations();
deletedUsersTest("SQLite", users, {
  kind: "sqlite",
  run: async (text, values = []) => ({
    rows: users.query(text).all(...values) as Record<string, unknown>[],
  }),
});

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

test("every read and write of a tenant's rows names the tenant", async () => {
  const adapter = await adapterOf(await createAuth());
  const calls: { method: string; model: string; fields: string[] }[] = [];
  const watched = <T extends object>(db: T): T =>
    new Proxy(db, {
      get(target, method: string) {
        const value = target[method as keyof T];
        if (typeof value !== "function") return value;
        if (method === "transaction") {
          return (work: (trx: object) => unknown) =>
            value.call(target, (trx: object) => work(watched(trx)));
        }
        return (input: { model: string; where?: { field: string }[]; data?: object }) => {
          const fields = input.where?.map(({ field }) => field) ?? Object.keys(input.data ?? {});
          if (input.model.startsWith("helpdesk"))
            calls.push({ method, model: input.model, fields });
          return value.call(target, input);
        };
      },
    });
  const repo = createBetterAuthRepository(watched(adapter));
  const scope: HelpdeskScope = { type: "organization", id: "a" };
  const now = new Date();
  const contactIn = async (key: string) =>
    (
      await repo.contacts.findOrCreate(scope, {
        identityKey: key,
        email: `${key}@example.com`,
        emailVerified: false,
        name: null,
        userId: null,
        createdAt: now,
      })
    ).contact.id;
  const [first, second, third] = [await contactIn("1"), await contactIn("2"), await contactIn("3")];
  await repo.counters.ensure(scope);
  for (const contactId of [first, second, third]) {
    const { id: ticketId } = await repo.tickets.create(scope, {
      number: await repo.counters.next(scope),
      contactId,
      subject: "S",
      status: "open",
      priority: "normal",
      assigneeId: null,
      teamId: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      dedupeKey: contactId,
    });
    const { id: conversationId } = await repo.conversations.create(scope, {
      ticketId,
      contactId,
      channel: "api",
      createdAt: now,
    });
    await repo.messages.create(scope, {
      conversationId,
      authorType: "contact",
      authorUserId: null,
      authorContactId: contactId,
      visibility: "public",
      body: "B",
      createdAt: now,
      dedupeKey: contactId,
    });
    await repo.accessTokens.create(scope, {
      tokenHash: contactId,
      ticketId,
      contactId,
      expiresAt: now,
    });
  }
  await repo.transaction(async (tx) => {
    await tx.contacts.hold?.(scope, first);
    await tx.contacts.lock(scope, second);
    await tx.tickets.reassignContact(scope, first, second);
    await tx.accessTokens.deleteByContact(scope, first);
    await tx.contacts.markMerged(scope, first, second, now);
    await tx.contacts.markMerged(scope, second, third, now);
  });
  const ids = [];
  for (const id of [first, second, third]) {
    ids.push(...((await repo.tickets.idsByContact?.(scope, id)) ?? []));
  }
  await repo.contacts.anonymize(scope, third, now);
  expect(await repo.contacts.erase(scope, third, ids)).toBe(2);

  const done = new Set(calls.map(({ method, model }) => `${method} ${model}`));
  for (const model of ["Ticket", "Conversation", "Message", "AccessToken", "Contact"]) {
    expect(done).toContain(`deleteMany helpdesk${model}`);
    expect(done).toContain(`findMany helpdesk${model}`);
  }
  expect(calls.filter(({ fields }) => !fields.includes("scopeKey"))).toEqual([]);
});

test("every column that refers to another row leads an index", () => {
  const missing: string[] = [];
  for (const [model, { fields, ...table }] of Object.entries(helpdeskSchema)) {
    const indexes = "indexes" in table ? table.indexes : [];
    for (const [field, attribute] of Object.entries(fields)) {
      if (!("references" in attribute) || "index" in attribute) continue;
      if (!indexes.some((index) => index.fields[0] === field)) missing.push(`${model}.${field}`);
    }
  }
  expect(missing).toEqual([]);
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
