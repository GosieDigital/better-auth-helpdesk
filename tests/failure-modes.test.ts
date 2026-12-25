import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { HelpdeskOptions, HelpdeskRepository } from "../src/index.js";
import { helpdesk } from "../src/index.js";
import { sha256 } from "../src/shared/crypto.js";
import { codeOf, createAuth, repositoryOf, signUp, type TestAuth } from "./harness.js";

/** A helpdesk on SQLite whose repository the test can tamper with. */
async function tampered(
  tamper: (repository: HelpdeskRepository) => HelpdeskRepository,
  options: HelpdeskOptions = {},
) {
  const database = new Database(":memory:");
  const base = await createAuth({}, { database });
  const repository = tamper(await repositoryOf(base));
  const auth = await createAuth(
    { agents: { resolveRoles: () => "admin" }, ...options, repository },
    { database },
  );
  return { auth, database };
}

/** Like Drizzle, Prisma and D1 by default: every write stands on its own. */
const withoutTransactions = (repository: HelpdeskRepository): HelpdeskRepository => {
  const store: HelpdeskRepository = {
    ...repository,
    capabilities: { transactions: false },
    transaction: (work) => work(store),
  };
  return store;
};

const mail = { email: "c@example.com", subject: "S", body: "B", idempotencyKey: "message-id-1" };

describe("found in the 0.0.1 correctness review", () => {
  test("without transactions, a ticket whose message was lost is not reported as filed", async () => {
    let broken = true;
    const { auth } = await tampered((repository) => {
      const messages: HelpdeskRepository["messages"] = {
        ...repository.messages,
        create: (scope, input) =>
          broken ? Promise.reject(new Error("disk")) : repository.messages.create(scope, input),
      };
      return withoutTransactions({ ...repository, messages });
    });
    const ingest = () => auth.api.ingestHelpdeskTicket({ body: mail });
    expect(await codeOf(ingest)).toBe("IDEMPOTENCY_CONFLICT");
    broken = false;
    expect(await codeOf(ingest)).toBe("IDEMPOTENCY_CONFLICT");
  });

  test("a call inside a host transaction fails at once instead of locking the database", async () => {
    let auth: TestAuth | undefined;
    let seen: unknown;
    const ingest = (when: "before" | "after") => async () => {
      if (hook !== when) return;
      await auth?.api.ingestHelpdeskTicket({ body: mail }).catch((error) => {
        seen = error;
      });
    };
    let hook: "before" | "after" = "before";
    auth = await createAuth(
      {},
      { databaseHooks: { user: { create: { before: ingest("before"), after: ingest("after") } } } },
    );
    await signUp(auth);
    expect(String(seen)).toContain("transaction");
    seen = undefined;
    hook = "after";
    await signUp(auth);
    expect(seen).toBeUndefined();
  });

  test("another Better Auth instance may call from its after hook", async () => {
    const support = await createAuth({});
    let failure: unknown;
    const shop = await createAuth(
      {},
      {
        databaseHooks: {
          user: {
            create: {
              after: async () => {
                await support.api.ingestHelpdeskTicket({ body: mail }).catch((error) => {
                  failure = error;
                });
              },
            },
          },
        },
      },
    );
    await signUp(shop);
    expect(failure).toBeUndefined();
  });

  test("without transactions, a duplicate waits for the first request to finish", async () => {
    const { auth } = await tampered((repository) => {
      const messages: HelpdeskRepository["messages"] = {
        ...repository.messages,
        async create(scope, input) {
          await Bun.sleep(100);
          return repository.messages.create(scope, input);
        },
      };
      return withoutTransactions({ ...repository, messages });
    });
    const ingest = () => auth.api.ingestHelpdeskTicket({ body: mail });
    const first = ingest();
    await Bun.sleep(30);
    const [one, two] = await Promise.all([first, ingest()]);
    expect(two.ticket.id).toBe(one.ticket.id);
  });

  test("a reply that races with a status change reopens the ticket and says so", async () => {
    const changes: string[] = [];
    let race = async () => {};
    const { auth } = await tampered((repository) => repository, {
      hooks: {
        beforeMessageSend: () => race(),
        afterTicketUpdate: (event) => void changes.push(event.actor.type),
      },
    });
    const { headers } = await signUp(auth);
    const { ticket, conversation } = await auth.api.ingestHelpdeskTicket({ body: mail });
    const set = (status: "resolved" | "closed") => async () => {
      await auth.api.updateHelpdeskTicket({ body: { ticketId: ticket.id, status }, headers });
    };
    const reply = () =>
      auth.api.ingestHelpdeskMessage({ body: { conversationId: conversation.id, body: "Hi" } });

    race = set("resolved");
    expect((await reply()).ticket.status).toBe("open");
    expect(changes).toEqual(["agent", "customer"]);
    race = set("closed");
    expect(await codeOf(reply)).toBe("TICKET_CLOSED");
  });

  test("inline delivery stops when its lease is over, so the sweep does not repeat it", async () => {
    const delivered: string[] = [];
    const { auth, database } = await tampered((repository) => repository, {
      outbox: { leaseSeconds: 1 },
      hooks: {
        async afterTicketCreate(event) {
          await Bun.sleep(1100);
          delivered.push(event.type);
        },
        afterMessageReceived: (event) => void delivered.push(event.type),
      },
    });
    await auth.api.ingestHelpdeskTicket({ body: mail });
    expect(delivered).toEqual(["ticket.created"]);
    await auth.api.sweepHelpdeskOutbox({});
    expect(delivered).toEqual(["ticket.created", "message.received"]);
    expect(database.query("SELECT * FROM helpdeskOutbox").all()).toEqual([]);
  });

  test("one storage error does not stop the rest of a sweep", async () => {
    let failures = 1;
    const { auth } = await tampered(
      (repository) => ({
        ...repository,
        outbox: {
          ...repository.outbox,
          complete: (record) =>
            failures-- > 0 ? Promise.reject(new Error("disk")) : repository.outbox.complete(record),
        },
      }),
      { outbox: { dispatch: "manual" }, hooks: { afterTicketCreate: () => {} } },
    );
    for (const idempotencyKey of ["message-1", "message-2", "message-3"]) {
      await auth.api.ingestHelpdeskTicket({ body: { ...mail, idempotencyKey } });
    }
    expect(await auth.api.sweepHelpdeskOutbox({})).toEqual({ delivered: 2, retrying: 1, dead: 0 });
  });

  test("a single attempt is refused for inline delivery: a crash would use it up", () => {
    expect(() => helpdesk({ outbox: { maxAttempts: 1 } })).toThrow(/at least 2/);
    expect(() => helpdesk({ outbox: { maxAttempts: 1, dispatch: "manual" } })).not.toThrow();
  });

  test("a contact's identity key fits an indexed MySQL column, however long the address", async () => {
    const { auth, database } = await tampered((repository) => repository);
    const label = "a".repeat(60);
    const email = `x@${label}.${label}.${label}.${label}.com`;
    await auth.api.ingestHelpdeskTicket({ body: { ...mail, email } });
    const [row] = database.query('SELECT "identityKey" AS key FROM helpdeskContact').all() as {
      key: string;
    }[];
    expect(row?.key.length).toBeLessThanOrEqual(191);
  });
});

describe("found in the 0.0.2 reliability review", () => {
  test("a duplicate that loses the race to a close still gets the stored message", async () => {
    let race: (() => Promise<unknown>) | undefined;
    const { auth, database } = await tampered((repository) => repository, {
      hooks: {
        async beforeMessageSend() {
          const run = race;
          race = undefined;
          await run?.();
        },
      },
    });
    const { headers } = await signUp(auth);
    const { ticket, conversation } = await auth.api.ingestHelpdeskTicket({ body: mail });
    const reply = () =>
      auth.api.ingestHelpdeskMessage({
        body: { conversationId: conversation.id, body: "Hi", idempotencyKey: "message-id-2" },
      });
    let first: Awaited<ReturnType<typeof reply>> | undefined;
    race = async () => {
      first = await reply();
      await auth.api.updateHelpdeskTicket({
        body: { ticketId: ticket.id, status: "closed" },
        headers,
      });
    };
    const second = await reply();
    expect(second.message.id).toBe(first?.message.id as string);
    expect(database.query("SELECT * FROM helpdeskMessage").all()).toHaveLength(2);
  });
});

test("a database failure is not blamed on an id of an unusual format", async () => {
  // A mail webhook would drop the message for good after a 400.
  const database = new Database(":memory:");
  const auth = await createAuth({}, { database, advanced: { database: { generateId: "uuid" } } });
  await auth.api.ingestHelpdeskTicket({ body: mail }); // Better Auth checks the schema once.
  database.run("DROP TABLE helpdeskContact");
  const call = auth.api.ingestHelpdeskTicket({
    body: { ...mail, idempotencyKey: "another-key", organizationId: "legacy-id" },
  });
  await expect(call).rejects.toThrow("no such table");
});

test("a conversation is not opened in a ticket that is given to somebody else meanwhile", async () => {
  let meanwhile = async () => {};
  let store: HelpdeskRepository | undefined;
  const { auth } = await tampered(
    (repository) => {
      store = repository;
      return {
        ...repository,
        transaction: async (work) => {
          await meanwhile();
          return repository.transaction(work);
        },
      };
    },
    { agents: { resolveRoles: () => "restricted" } },
  );
  const [rita, other] = [await signUp(auth), await signUp(auth)];
  const { ticket } = await auth.api.ingestHelpdeskTicket({ body: mail });
  const scope = { type: "instance", id: "default" } as const;
  const give = async (assigneeId: string) => {
    await store?.tickets.update(scope, ticket.id, { assigneeId });
  };
  const open = () =>
    auth.api.createHelpdeskConversation({
      body: { ticketId: ticket.id, channel: "phone" },
      headers: rita.headers,
    });
  await give(rita.id);
  await open();
  meanwhile = () => give(other.id);
  expect(await codeOf(open())).toBe("TICKET_NOT_FOUND");
});

test("a user can be deleted when the helpdesk fails to forget them", async () => {
  const { auth } = await tampered((repository) => {
    const store: HelpdeskRepository = {
      ...repository,
      transaction: (work) => work(store),
      forgetUser: () => Promise.reject(new Error("database gone")),
    };
    return store;
  });
  const user = await signUp(auth);
  const { internalAdapter } = await auth.$context;
  await internalAdapter.deleteUser(user.id);
  expect(await internalAdapter.findUserById(user.id)).toBeNull();
});

test("without transactions, a token of the old address does not come back when its removal fails", async () => {
  let broken = false;
  const { auth } = await tampered((repository) =>
    withoutTransactions({
      ...repository,
      accessTokens: {
        ...repository.accessTokens,
        deleteByContact: (scope, id) =>
          broken
            ? Promise.reject(new Error("disk"))
            : repository.accessTokens.deleteByContact(scope, id),
      },
    }),
  );
  const user = await signUp(auth);
  const { ticket } = await auth.api.createHelpdeskCustomerTicket({
    body: { subject: "S", body: "B" },
    headers: user.headers,
  });
  const query = { ticketId: ticket.id };
  const { accessToken } = await auth.api.issueHelpdeskAccessToken({ body: query });
  const headers = new Headers({ "x-helpdesk-token": accessToken });
  const open = () => auth.api.getHelpdeskCustomerTicket({ query, headers });
  expect((await open()).id).toBe(ticket.id);
  broken = true;
  const { internalAdapter } = await auth.$context;
  await internalAdapter.updateUser(user.id, { email: "moved@example.com" });
  // The change of the account is not undone.
  expect(await internalAdapter.findUserById(user.id)).toMatchObject({ email: "moved@example.com" });
  expect(await codeOf(open)).toBe("HELPDESK_UNAUTHORIZED");
  broken = false;
  const next = await auth.api.issueHelpdeskAccessToken({ body: query });
  headers.set("x-helpdesk-token", next.accessToken);
  expect((await open()).id).toBe(ticket.id);
});

test("without transactions, a token for the old address that is stored during the change ends too", async () => {
  let meanwhile: (() => Promise<unknown>) | undefined;
  let store = {} as HelpdeskRepository;
  const { auth } = await tampered((repository) => {
    store = repository;
    return withoutTransactions({
      ...repository,
      accessTokens: {
        ...repository.accessTokens,
        deleteByContact: async (scope, contactId) => {
          await repository.accessTokens.deleteByContact(scope, contactId);
          const run = meanwhile;
          meanwhile = undefined;
          await run?.();
        },
      },
    });
  });
  const user = await signUp(auth);
  const { ticket } = await auth.api.createHelpdeskCustomerTicket({
    body: { subject: "S", body: "B" },
    headers: user.headers,
  });
  const scope = { type: "instance", id: "default" } as const;
  const { contactId } = (await store.tickets.findById(scope, ticket.id)) ?? { contactId: "" };
  const token = crypto.randomUUID();
  // As `issueHelpdeskAccessToken` does after it has compared the old address with the account.
  meanwhile = async () =>
    store.accessTokens.create(scope, {
      tokenHash: await sha256(token),
      ticketId: ticket.id,
      contactId,
      expiresAt: new Date(Date.now() + 60_000),
    });
  const { internalAdapter } = await auth.$context;
  await internalAdapter.updateUser(user.id, { email: "moved@example.com" });
  expect(meanwhile).toBeUndefined();
  expect((await store.contacts.findById(scope, contactId))?.email).toBe("moved@example.com");
  const open = auth.api.getHelpdeskCustomerTicket({
    query: { ticketId: ticket.id },
    headers: new Headers({ "x-helpdesk-token": token }),
  });
  expect(await codeOf(open)).toBe("HELPDESK_UNAUTHORIZED");
});

test("a token that ends while a message is tried again writes nothing", async () => {
  let meanwhile: (() => Promise<unknown>) | undefined;
  const { auth } = await tampered((repository) => ({
    ...repository,
    transaction: (work) =>
      repository
        .transaction((tx) =>
          work({
            ...tx,
            tickets: {
              ...tx.tickets,
              // The first attempt meets somebody else's write.
              update: async (...change) => {
                if (!meanwhile) return tx.tickets.update(...change);
                return null;
              },
            },
          }),
        )
        .catch(async (error) => {
          await meanwhile?.();
          meanwhile = undefined;
          throw error;
        }),
  }));
  const user = await signUp(auth);
  const { ticket, conversation } = await auth.api.createHelpdeskCustomerTicket({
    body: { subject: "S", body: "B" },
    headers: user.headers,
  });
  const { accessToken } = await auth.api.issueHelpdeskAccessToken({
    body: { ticketId: ticket.id },
  });
  const { adapter } = await auth.$context;
  meanwhile = () =>
    adapter.update({
      model: "user",
      where: [{ field: "id", value: user.id }],
      update: { email: "moved@example.com" },
    });
  const send = auth.api.sendHelpdeskCustomerMessage({
    body: { conversationId: conversation.id, body: "Late" },
    headers: new Headers({ "x-helpdesk-token": accessToken }),
  });
  expect(await codeOf(send)).toBe("HELPDESK_UNAUTHORIZED");
  const { items } = await auth.api.listHelpdeskMessages({
    query: { conversationId: conversation.id },
    headers: user.headers,
  });
  expect(items.map(({ body }) => body)).toEqual(["B"]);
});

test("an outdated look at a contact does not delete the token somebody else has issued since", async () => {
  let meanwhile: (() => Promise<unknown>) | undefined;
  const { auth } = await tampered((repository) => ({
    ...repository,
    contacts: {
      ...repository.contacts,
      listByUser: async (userId) => {
        const found = (await repository.contacts.listByUser?.(userId)) ?? [];
        await meanwhile?.();
        return found;
      },
    },
  }));
  const user = await signUp(auth);
  const { ticket } = await auth.api.createHelpdeskCustomerTicket({
    body: { subject: "S", body: "B" },
    headers: user.headers,
  });
  const query = { ticketId: ticket.id };
  let accessToken = "";
  meanwhile = async () => {
    ({ accessToken } = await auth.api.issueHelpdeskAccessToken({ body: query }));
  };
  const { internalAdapter } = await auth.$context;
  await internalAdapter.updateUser(user.id, { email: "moved@example.com" });
  const headers = new Headers({ "x-helpdesk-token": accessToken });
  expect((await auth.api.getHelpdeskCustomerTicket({ query, headers })).id).toBe(ticket.id);
});

for (const foreignKeys of ["ON", "OFF"]) {
  for (const known of [true, false]) {
    test(`an account that is deleted while \`canSubmit\` runs files nothing: ${known ? "known" : "new"} contact, foreign keys ${foreignKeys}`, async () => {
      let meanwhile: (() => Promise<unknown>) | undefined;
      const { auth, database } = await tampered((repository) => repository, {
        customers: {
          canSubmit: async () => {
            await meanwhile?.();
            return true;
          },
        },
      });
      database.run(`PRAGMA foreign_keys = ${foreignKeys}`);
      const user = await signUp(auth);
      const file = () =>
        auth.api.createHelpdeskCustomerTicket({
          body: { subject: "S", body: "B" },
          headers: user.headers,
        });
      if (known) await file();
      const { internalAdapter } = await auth.$context;
      meanwhile = () => internalAdapter.deleteUser(user.id);
      expect(await codeOf(file)).toBe("HELPDESK_UNAUTHORIZED");
      const count = (sql: string) => database.query(`SELECT count(*) AS n FROM ${sql}`).get();
      expect(count("helpdeskTicket")).toEqual({ n: known ? 1 : 0 });
      // Or nobody could merge or change the contact any more.
      expect(count("helpdeskContact WHERE userId IS NOT NULL")).toEqual({ n: 0 });
    });
  }
}

test("updating a user that does not exist is no error because of the helpdesk", async () => {
  // Better Auth 1.7.21 runs the hook all the same, with null.
  const { internalAdapter } = await (await createAuth()).$context;
  expect(await internalAdapter.updateUser("missing", { name: "X" })).toBeNull();
});

test("an agent with `ticket:read` still changes their ticket if their account is deleted meanwhile", async () => {
  // docs/SECURITY.md, "Requests that are under way". They may see every ticket, whoever has it.
  let meanwhile: (() => Promise<unknown>) | undefined;
  const { auth } = await tampered((repository) => repository, {
    hooks: { beforeTicketUpdate: async () => void (await meanwhile?.()) },
  });
  const [agent, customer] = [await signUp(auth), await signUp(auth)];
  const { ticket } = await auth.api.createHelpdeskCustomerTicket({
    body: { subject: "S", body: "B" },
    headers: customer.headers,
  });
  const ticketId = ticket.id;
  await auth.api.assignHelpdeskTicket({
    body: { ticketId, assigneeId: agent.id },
    headers: agent.headers,
  });
  const { internalAdapter } = await auth.$context;
  meanwhile = () => internalAdapter.deleteUser(agent.id);
  const late = auth.api.updateHelpdeskTicket({
    body: { ticketId, subject: "Late" },
    headers: agent.headers,
  });
  expect(await late).toMatchObject({ subject: "Late", assigneeId: null });
});
