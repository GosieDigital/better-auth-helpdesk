import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { DEFAULT_ROLES, HELPDESK_PERMISSIONS, type HelpdeskPermission } from "../src/index.js";
import { createAuth, repositoryOf, signUp } from "./harness.js";

/** One role per permission, so that a test can grant any combination. */
const roles = Object.fromEntries(HELPDESK_PERMISSIONS.map((name) => [name, [name]]));

async function setup() {
  let granted: readonly HelpdeskPermission[] = HELPDESK_PERMISSIONS;
  const database = new Database(":memory:");
  const auth = await createAuth(
    { roles, agents: { resolveRoles: () => [...granted] }, hooks: { afterTicketCreate() {} } },
    { database },
  );
  const { api } = auth;
  const { headers } = await signUp(auth);
  const { contact } = await api.createHelpdeskContact({
    body: { email: "c@example.com" },
    headers,
  });
  const filed = { contactId: contact.id, subject: "SECRET", body: "B", idempotencyKey: "same-key" };
  const { ticket, conversation } = await api.createHelpdeskTicket({ body: filed, headers });
  const ticketId = ticket.id;
  const conversationId = conversation.id;
  const store = await repositoryOf(auth);
  /** For operations that use a contact up. */
  const newContact = async () =>
    (
      await store.contacts.findOrCreate(
        { type: "instance", id: "default" },
        {
          identityKey: crypto.randomUUID(),
          email: "n@example.com",
          emailVerified: false,
          name: null,
          userId: null,
          createdAt: new Date(),
        },
      )
    ).contact.id;

  /** Every agent operation, with exactly the permissions it needs. */
  const operations: Record<string, [HelpdeskPermission[], () => Promise<unknown>]> = {
    "ticket.get": [["ticket:read"], () => api.getHelpdeskTicket({ query: { ticketId }, headers })],
    "ticket.getByNumber": [
      ["ticket:read"],
      () => api.getHelpdeskTicketByNumber({ query: { number: 1 }, headers }),
    ],
    "ticket.list": [["ticket:read"], () => api.listHelpdeskTickets({ query: {}, headers })],
    "ticket.create": [
      ["ticket:read", "ticket:create"],
      () => api.createHelpdeskTicket({ body: { ...filed, idempotencyKey: undefined }, headers }),
    ],
    "ticket.create, repeated": [
      ["ticket:read", "ticket:create"],
      () => api.createHelpdeskTicket({ body: filed, headers }),
    ],
    "ticket.update": [
      ["ticket:read", "ticket:update"],
      () => api.updateHelpdeskTicket({ body: { ticketId, subject: crypto.randomUUID() }, headers }),
    ],
    "ticket.update without a change": [
      ["ticket:read", "ticket:update"],
      () => api.updateHelpdeskTicket({ body: { ticketId }, headers }),
    ],
    "ticket.assign": [
      ["ticket:read", "ticket:assign"],
      () => api.assignHelpdeskTicket({ body: { ticketId, assigneeId: null }, headers }),
    ],
    "conversation.create": [
      ["ticket:read", "conversation:create"],
      () => api.createHelpdeskConversation({ body: { ticketId, channel: "phone" }, headers }),
    ],
    "conversation.list": [
      ["ticket:read", "conversation:read"],
      () => api.listHelpdeskConversations({ query: { ticketId }, headers }),
    ],
    "message.send": [
      ["ticket:read", "message:create"],
      () => api.sendHelpdeskMessage({ body: { conversationId, body: "B" }, headers }),
    ],
    "message.send, internal": [
      ["ticket:read", "message:create-internal"],
      () =>
        api.sendHelpdeskMessage({
          body: { conversationId, body: "NOTE", visibility: "internal" },
          headers,
        }),
    ],
    "message.list": [
      ["ticket:read", "conversation:read"],
      () => api.listHelpdeskMessages({ query: { conversationId }, headers }),
    ],
    "contact.create": [
      ["contact:read", "contact:create"],
      () => api.createHelpdeskContact({ body: { email: "c@example.com" }, headers }),
    ],
    "contact.get": [
      ["contact:read"],
      () => api.getHelpdeskContact({ query: { contactId: contact.id }, headers }),
    ],
    "contact.list": [["contact:read"], () => api.listHelpdeskContacts({ query: {}, headers })],
    "contact.update": [
      ["contact:read", "contact:update"],
      async () =>
        api.updateHelpdeskContact({ body: { contactId: await newContact(), name: "N" }, headers }),
    ],
    "contact.merge": [
      ["contact:read", "contact:merge", "ticket:read"],
      async () =>
        api.mergeHelpdeskContacts({
          body: { sourceId: await newContact(), targetId: await newContact() },
          headers,
        }),
    ],
    "contact.delete": [
      ["contact:read", "contact:delete", "ticket:read"],
      async () =>
        api.deleteHelpdeskContact({
          body: { contactId: await newContact(), mode: "erase" },
          headers,
        }),
    ],
    "contact.export": [
      ["contact:read", "contact:export", "ticket:read", "conversation:read"],
      () => api.exportHelpdeskContact({ body: { contactId: contact.id }, headers }),
    ],
    "contact.export, with notes": [
      [
        "contact:read",
        "contact:export",
        "ticket:read",
        "conversation:read",
        "message:read-internal",
      ],
      () =>
        api.exportHelpdeskContact({
          body: { contactId: contact.id, includeInternal: true },
          headers,
        }),
    ],
    "event.listDead": [
      ["helpdesk:admin"],
      () => api.listHelpdeskDeadEvents({ query: {}, headers }),
    ],
    "event.retry": [
      ["helpdesk:admin"],
      () => {
        database.run("DELETE FROM helpdeskOutbox");
        database.run(
          `INSERT INTO helpdeskOutbox (id, scopeKey, type, payload, status, attempts, availableAt, createdAt)
           VALUES ('dead', (SELECT scopeKey FROM helpdeskTicket LIMIT 1), 'ticket.created',
             '{"actor":{"type":"agent","id":"x"},"data":{}}', 'dead', 8, '2026-01-01', '2026-01-01')`,
        );
        return api.retryHelpdeskEvent({ body: { eventId: "dead" }, headers });
      },
    ],
  };

  /** What the operation answers to an agent who has only these permissions. */
  const answer = async (operation: string, permissions: readonly HelpdeskPermission[]) => {
    granted = permissions;
    const run = operations[operation]?.[1] as () => Promise<unknown>;
    return run().then(
      () => "allowed",
      (error) => error.body?.code ?? String(error),
    );
  };
  const stored = () =>
    ["helpdeskTicket", "helpdeskConversation", "helpdeskMessage"].map((table) =>
      database.query(`SELECT * FROM ${table} ORDER BY id`).all(),
    );
  return { auth, headers, operations, answer, stored, database };
}

describe("every agent operation", () => {
  test("works with exactly its permissions, and with none of them missing", async () => {
    const { operations, answer } = await setup();
    const actual: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const [name, [needed]] of Object.entries(operations)) {
      actual[name] = await answer(name, needed);
      expected[name] = "allowed";
      for (const missing of needed) {
        // Without the narrower ones too: they would grant a part of it.
        const rest = HELPDESK_PERMISSIONS.filter(
          (permission) =>
            permission !== missing &&
            !(missing.endsWith(":read") && permission.startsWith(`${missing}-`)),
        );
        actual[`${name} without ${missing}`] = await answer(name, rest);
        expected[`${name} without ${missing}`] = "HELPDESK_FORBIDDEN";
      }
    }
    expect(actual).toEqual(expected);
  });

  test("follows from every combination of read, update, assign and message permissions", async () => {
    const { operations, answer, stored } = await setup();
    const varied = [
      "ticket:read",
      "ticket:update",
      "ticket:assign",
      "message:create",
      "message:create-internal",
    ] as const;
    for (let mask = 0; mask < 2 ** varied.length; mask++) {
      const permissions = varied.filter((_, bit) => mask & (1 << bit));
      for (const [name, [needed]] of Object.entries(operations)) {
        const allowed = needed.every((one) => (permissions as string[]).includes(one));
        const before = allowed || stored();
        const result = await answer(name, permissions);
        expect([name, permissions, result]).toEqual([
          name,
          permissions,
          allowed ? "allowed" : "HELPDESK_FORBIDDEN",
        ]);
        if (!allowed) expect(stored()).toEqual(before as unknown[][]);
      }
    }
  });
});

test("the built-in roles can do what docs/PERMISSIONS.md says", async () => {
  const { operations, answer } = await setup();
  const can = async (role: keyof typeof DEFAULT_ROLES) => {
    const allowed: string[] = [];
    for (const name of Object.keys(operations)) {
      if ((await answer(name, DEFAULT_ROLES[role])) === "allowed") allowed.push(name);
    }
    return allowed;
  };
  const all = Object.keys(operations);
  expect(await can("admin")).toEqual(all);
  expect(await can("agent")).toEqual(
    all.filter((name) => !/^(event|contact\.(merge|delete|export))/.test(name)),
  );
  // The ticket is not theirs, and nobody's.
  expect(await can("restricted")).toEqual(["ticket.list"]);
  expect(await can("viewer")).toEqual([
    "ticket.get",
    "ticket.getByNumber",
    "ticket.list",
    "conversation.list",
    "message.list",
    "contact.get",
    "contact.list",
  ]);
});

test("internal notes need message:read-internal", async () => {
  const { auth, headers, answer, operations } = await setup();
  expect(await answer("message.send, internal", HELPDESK_PERMISSIONS)).toBe("allowed");
  const list = async (permissions: readonly HelpdeskPermission[]) => {
    await answer("ticket.get", permissions);
    return JSON.stringify(await operations["message.list"]?.[1]());
  };
  const reader = ["ticket:read", "conversation:read"] as const;
  expect(await list(reader)).not.toContain("NOTE");
  expect(await list([...reader, "message:read-internal"])).toContain("NOTE");
  expect((await auth.api.getHelpdeskAgent({ query: {}, headers })).permissions).toEqual([
    "ticket:read",
    "conversation:read",
    "message:read-internal",
  ]);
});

test("a role with the name of a built-in one replaces it", async () => {
  const auth = await createAuth({
    agents: { resolveRoles: () => "restricted" },
    roles: { restricted: ["ticket:read"] },
  });
  const { headers } = await signUp(auth);
  expect((await auth.api.getHelpdeskAgent({ query: {}, headers })).permissions).toEqual([
    "ticket:read",
  ]);
});
