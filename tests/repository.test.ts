import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { betterAuth, type DBAdapter } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { getMigrations } from "better-auth/db/migration";
import { type HelpdeskRepository, type HelpdeskScope, helpdesk } from "../src/index.js";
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
const withSerialIds = async () => {
  // The plugin refuses this combination because of id reuse, so use only its tables.
  const auth = betterAuth({
    baseURL: BASE_URL,
    database: new Database(":memory:"),
    advanced: { database: { generateId: "serial" } },
    plugins: [{ id: "tables", schema: helpdesk().schema }],
  });
  await (await getMigrations(auth.options)).runMigrations();
  return createBetterAuthRepository((await auth.$context).adapter as unknown as DBAdapter);
};
repositoryContract("SQLite with serial ids", withSerialIds, { late: "deleted" });

/** The other correct answer to a ticket that is not in the list: refuse. */
const refusing = (own: HelpdeskRepository): HelpdeskRepository => ({
  ...own,
  transaction: (work) => own.transaction((tx) => work(refusing(tx))),
  contacts: {
    ...own.contacts,
    async erase(scope, id, ticketIds) {
      const { items } = await own.contacts.list(scope, { mergedIntoId: id, limit: 100 });
      for (const contactId of ticketIds ? [id, ...items.map((item) => item.id)] : []) {
        const found = (await own.tickets.idsByContact?.(scope, contactId)) ?? [];
        if (found.some((ticket) => !ticketIds?.includes(ticket))) return -1;
      }
      return own.contacts.erase(scope, id, ticketIds);
    },
  },
});
repositoryContract("one that refuses late tickets", async () => refusing(await withSerialIds()), {
  late: "refused",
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
  // With one ticket that is not in the list. It belongs to the first contact, which is looked at first.
  expect(ids).toHaveLength(3);
  const start = calls.length;
  expect(await repo.contacts.erase(scope, third, ids.slice(1))).toBe(2);
  // The contact and the known tickets are locked before the first read. The late one is locked after
  // the known ones are gone, and its conversations are changed before anybody looks for them.
  const order = calls.slice(start).map(({ method, model }) => `${method} ${model.slice(8)}`);
  expect(order.slice(0, 3)).toEqual([
    "updateMany Contact",
    "updateMany Ticket",
    "findMany Contact",
  ]);
  const late = order.lastIndexOf("updateMany Ticket");
  expect(order.filter((step) => step === "updateMany Ticket")).toHaveLength(2);
  expect(order.slice(3, late).filter((step) => step === "deleteMany Ticket")).toHaveLength(2);
  expect(order.slice(late)).toEqual([
    "updateMany Ticket",
    "updateMany Conversation",
    "findMany Conversation",
    "deleteMany Message",
    "findMany Conversation",
    "findMany Message",
    "deleteMany Conversation",
    "findMany AccessToken",
    "deleteMany Ticket",
    "findMany Contact",
    "deleteMany Contact",
    "deleteMany Contact",
  ]);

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

describe("forgetting a user", () => {
  const scope: HelpdeskScope = { type: "instance", id: "default" };
  /** A ticket of theirs, and an adapter that calls this before each write. */
  async function desk(beforeWrite: (model: string) => unknown) {
    const adapter = await adapterOf(await createAuth());
    const watched = <T extends object>(db: T): T =>
      new Proxy(db, {
        get(target, method) {
          // biome-ignore lint/suspicious/noExplicitAny: any method of the adapter
          const own = (target as any)[method];
          if (method === "transaction") {
            return (work: (trx: object) => unknown) => own((trx: object) => work(watched(trx)));
          }
          if (method !== "updateMany") return own;
          return async (input: { model: string }) => {
            await beforeWrite(input.model);
            return own(input);
          };
        },
      });
    const { id } = await adapter.create<{ id: string }>({
      model: "helpdeskTicket",
      data: {
        scopeKey: "instance:default",
        contactId: "c1",
        subject: "S",
        status: "open",
        priority: "normal",
        assigneeId: "gone",
        version: 1,
        createdAt: new Date(),
        updatedAt: new Date(),
        dedupeKey: "k",
      },
    });
    const store = createBetterAuthRepository(watched(adapter));
    const assignee = async () => (await store.tickets.findById(scope, id))?.assigneeId;
    return { adapter, store, assignee };
  }
  const deadlock = () => Object.assign(new Error("Deadlock found"), { code: "ER_LOCK_DEADLOCK" });

  test("leaves a ticket alone that somebody gave to another user meanwhile", async () => {
    const { adapter, store, assignee } = await desk(() =>
      adapter.update({
        model: "helpdeskTicket",
        where: [{ field: "contactId", value: "c1" }],
        update: { assigneeId: "alive" },
      }),
    );
    await store.forgetUser("gone");
    expect(await assignee()).toBe("alive");
  });

  test("writes again after a deadlock, and gives up after five", async () => {
    let [left, writes] = [4, 0];
    const { store, assignee } = await desk(() => {
      writes++;
      if (left-- > 0) throw deadlock();
    });
    await store.forgetUser("gone");
    expect([await assignee(), writes]).toEqual([null, 5]);

    const never = await desk(() => {
      throw deadlock();
    });
    await expect(never.store.forgetUser("gone")).rejects.toThrow("Deadlock found");
  });

  test("in a transaction, a deadlock runs all of it again", async () => {
    let left = 1;
    const { store, assignee } = await desk(() => {
      if (left-- > 0) throw deadlock();
    });
    let runs = 0;
    await store.transaction((tx) => {
      runs++;
      return tx.forgetUser("gone");
    });
    expect([await assignee(), runs]).toEqual([null, 2]);
  });
});
