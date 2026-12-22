import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { admin } from "better-auth/plugins/admin";
import { HELPDESK_PERMISSIONS, HelpdeskError, helpdesk } from "../src/index.js";
import { codeOf, createAuth, http, signUp, type TestAuth, type TestUser } from "./harness.js";

/** Grants roles by email prefix, so each test user's role is visible in its address. */
const byEmail = ({ user }: { user: { email: string } }) => user.email.split(".")[0] ?? null;

describe("single tenant", () => {
  let auth: TestAuth;
  let agent: TestUser;
  let viewer: TestUser;
  let outsider: TestUser;

  beforeAll(async () => {
    auth = await createAuth({ agents: { resolveRoles: byEmail } });
    agent = await signUp(auth, "agent.one@example.com");
    viewer = await signUp(auth, "viewer.one@example.com");
    outsider = await signUp(auth, "nobody.one@example.com");
  });

  const newTicket = async (headers = agent.headers) => {
    const { contact } = await auth.api.createHelpdeskContact({
      body: { email: "customer@example.com", name: "Customer" },
      headers: agent.headers,
    });
    return auth.api.createHelpdeskTicket({
      body: { contactId: contact.id, subject: "Printer on fire", body: "Please help" },
      headers,
    });
  };

  test("works without the organization plugin installed", async () => {
    const bare = betterAuth({
      baseURL: "http://localhost:3000",
      secret: "test-secret-that-is-long-enough-for-better-auth",
      database: new Database(":memory:"),
      emailAndPassword: { enabled: true },
      logger: { disabled: true },
      plugins: [helpdesk({ agents: { resolveRoles: () => "admin" } })],
    });
    const migrations = await getMigrations(bare.options);
    const tables = migrations.toBeCreated.map((table) => table.table);
    expect(tables).not.toContain("organization");
    expect(tables).toContain("helpdeskTicket");
    await migrations.runMigrations();

    const { headers } = await signUp(bare);
    const { contact } = await bare.api.createHelpdeskContact({
      body: { email: "c@example.com" },
      headers,
    });
    const { ticket } = await bare.api.createHelpdeskTicket({
      body: { contactId: contact.id, subject: "Hi", body: "Hello" },
      headers,
    });
    expect((await bare.api.listHelpdeskTickets({ query: {}, headers })).items).toEqual([ticket]);
  });

  test("creates a ticket with its conversation and first message", async () => {
    const { ticket, conversation } = await newTicket();
    expect(ticket).toMatchObject({ status: "open", priority: "normal", version: 1 });
    expect(conversation.ticketId).toBe(ticket.id);
    const { items } = await auth.api.listHelpdeskMessages({
      query: { conversationId: conversation.id },
      headers: agent.headers,
    });
    expect(items).toMatchObject([
      { body: "Please help", authorType: "agent", authorUserId: agent.id, visibility: "public" },
    ]);
  });

  test("rejects callers without a session or without a role", async () => {
    const { ticket } = await newTicket();
    const query = { ticketId: ticket.id };
    expect(await codeOf(auth.api.getHelpdeskTicket({ query, headers: new Headers() }))).toBe(
      "UNAUTHORIZED",
    );
    expect(await codeOf(auth.api.getHelpdeskTicket({ query, headers: outsider.headers }))).toBe(
      "HELPDESK_FORBIDDEN",
    );
  });

  test("a viewer reads but cannot write", async () => {
    const { ticket, conversation } = await newTicket();
    const { headers } = viewer;
    const read = await auth.api.getHelpdeskTicket({ query: { ticketId: ticket.id }, headers });
    expect(read.id).toBe(ticket.id);
    const writes = [
      () => newTicket(headers),
      () =>
        auth.api.updateHelpdeskTicket({ body: { ticketId: ticket.id, status: "closed" }, headers }),
      () =>
        auth.api.assignHelpdeskTicket({ body: { ticketId: ticket.id, assigneeId: null }, headers }),
      () =>
        auth.api.createHelpdeskConversation({
          body: { ticketId: ticket.id, channel: "x" },
          headers,
        }),
      () =>
        auth.api.sendHelpdeskMessage({
          body: { conversationId: conversation.id, body: "x" },
          headers,
        }),
      () => auth.api.createHelpdeskContact({ body: { email: "x@example.com" }, headers }),
    ];
    for (const write of writes) expect(await codeOf(write)).toBe("HELPDESK_FORBIDDEN");
  });

  test("only helpdesk:admin reaches the outbox", async () => {
    const boss = await signUp(auth, "admin.one@example.com");
    expect(
      await codeOf(auth.api.listHelpdeskDeadEvents({ query: {}, headers: agent.headers })),
    ).toBe("HELPDESK_FORBIDDEN");
    const { items } = await auth.api.listHelpdeskDeadEvents({ query: {}, headers: boss.headers });
    expect(items).toEqual([]);
  });

  test("hides internal notes from roles without message:read-internal", async () => {
    const custom = await createAuth({
      agents: { resolveRoles: byEmail },
      roles: { trainee: ["ticket:read", "conversation:read"] },
    });
    const senior = await signUp(custom, "agent.x@example.com");
    const trainee = await signUp(custom, "trainee.x@example.com");
    const { contact } = await custom.api.createHelpdeskContact({
      body: { email: "c@example.com" },
      headers: senior.headers,
    });
    const { conversation } = await custom.api.createHelpdeskTicket({
      body: { contactId: contact.id, subject: "S", body: "public" },
      headers: senior.headers,
    });
    await custom.api.sendHelpdeskMessage({
      body: { conversationId: conversation.id, body: "secret", visibility: "internal" },
      headers: senior.headers,
    });
    const bodies = async (user: TestUser) =>
      (
        await custom.api.listHelpdeskMessages({
          query: { conversationId: conversation.id },
          headers: user.headers,
        })
      ).items.map((message) => message.body);
    expect((await bodies(senior)).sort()).toEqual(["public", "secret"]);
    expect(await bodies(trainee)).toEqual(["public"]);
  });

  test("closing sets closedAt and reopening clears it", async () => {
    const { ticket } = await newTicket();
    const set = (status: "open" | "closed") =>
      auth.api.updateHelpdeskTicket({
        body: { ticketId: ticket.id, status },
        headers: agent.headers,
      });
    expect((await set("closed")).closedAt).toBeInstanceOf(Date);
    expect((await set("open")).closedAt).toBeNull();
  });

  test("a stale expectedVersion is a conflict and changes nothing", async () => {
    const { ticket } = await newTicket();
    const update = (subject: string) =>
      auth.api.updateHelpdeskTicket({
        body: { ticketId: ticket.id, subject, expectedVersion: 1 },
        headers: agent.headers,
      });
    expect((await update("first")).version).toBe(2);
    expect(await codeOf(update("second"))).toBe("TICKET_CONFLICT");
    const query = { ticketId: ticket.id };
    const current = await auth.api.getHelpdeskTicket({ query, headers: agent.headers });
    expect(current.subject).toBe("first");
  });

  test("an update that changes nothing does not bump the version", async () => {
    const { ticket } = await newTicket();
    const same = await auth.api.updateHelpdeskTicket({
      body: { ticketId: ticket.id, status: "open" },
      headers: agent.headers,
    });
    expect(same.version).toBe(1);
  });

  test("assigns only to agents, and never to a team", async () => {
    const { ticket } = await newTicket();
    const assign = (body: { assigneeId?: string | null; teamId?: string }) =>
      auth.api.assignHelpdeskTicket({
        body: { ticketId: ticket.id, ...body },
        headers: agent.headers,
      });
    expect((await assign({ assigneeId: agent.id })).assigneeId).toBe(agent.id);
    expect(await codeOf(assign({ assigneeId: outsider.id }))).toBe("INVALID_ASSIGNEE");
    expect(await codeOf(assign({ assigneeId: "missing" }))).toBe("INVALID_ASSIGNEE");
    expect(await codeOf(assign({ teamId: "any" }))).toBe("INVALID_TEAM");
    expect((await assign({ assigneeId: null })).assigneeId).toBeNull();
  });

  test("a closed ticket takes internal notes but no public messages", async () => {
    const { ticket, conversation } = await newTicket();
    await auth.api.updateHelpdeskTicket({
      body: { ticketId: ticket.id, status: "closed" },
      headers: agent.headers,
    });
    const send = (visibility: "public" | "internal") =>
      auth.api.sendHelpdeskMessage({
        body: { conversationId: conversation.id, body: "x", visibility },
        headers: agent.headers,
      });
    expect(await codeOf(send("public"))).toBe("TICKET_CLOSED");
    expect((await send("internal")).ticket.status).toBe("closed");
  });

  test("repeating an idempotency key returns the first result", async () => {
    const { contact } = await auth.api.createHelpdeskContact({
      body: { email: "idem@example.com" },
      headers: agent.headers,
    });
    const create = (user: TestUser) =>
      auth.api.createHelpdeskTicket({
        body: {
          contactId: contact.id,
          subject: "Once",
          body: "Once",
          idempotencyKey: "request-0001",
        },
        headers: user.headers,
      });
    const results = await Promise.all([create(agent), create(agent), create(agent)]);
    expect(new Set(results.map((r) => r.ticket.id)).size).toBe(1);
    expect(new Set(results.map((r) => r.conversation.id)).size).toBe(1);

    // The key belongs to the caller: a colleague using the same one gets their own ticket.
    const colleague = await signUp(auth, "agent.two@example.com");
    expect((await create(colleague)).ticket.id).not.toBe(results[0]?.ticket.id);

    const send = () =>
      auth.api.sendHelpdeskMessage({
        body: {
          conversationId: results[0]?.conversation.id ?? "",
          body: "Hi",
          idempotencyKey: "message-0001",
        },
        headers: agent.headers,
      });
    expect((await send()).message.id).toBe((await send()).message.id);
  });

  test("validates input and rejects a malformed cursor", async () => {
    const { headers } = agent;
    const list = (query: string) =>
      http(auth, "GET", `/helpdesk/ticket/list?${query}`, { headers });
    expect((await list("limit=101")).status).toBe(400);
    expect((await list("status=nonsense")).status).toBe(400);
    for (const cursor of ["garbage", btoa("[]"), btoa('["createdAt:desc",1,"x"]')]) {
      const response = await list(`cursor=${encodeURIComponent(cursor)}`);
      expect(response).toMatchObject({ status: 400, json: { code: "INVALID_CURSOR" } });
    }
  });

  test("an organizationId is ignored: there is only one tenant", async () => {
    const { ticket } = await newTicket();
    const found = await auth.api.getHelpdeskTicket({
      query: { ticketId: ticket.id, organizationId: "some-other-tenant" },
      headers: agent.headers,
    });
    expect(found.id).toBe(ticket.id);
  });

  test("agents.userIds grants the admin role", async () => {
    const ids: string[] = [];
    const listed = await createAuth({ agents: { userIds: ids } });
    const user = await signUp(listed);
    const { headers } = user;
    expect(await codeOf(listed.api.getHelpdeskAgent({ headers }))).toBe("HELPDESK_FORBIDDEN");

    const same = await createAuth(
      { agents: { userIds: [user.id] } },
      { database: listed.options.database },
    );
    const me = await same.api.getHelpdeskAgent({ headers });
    expect(me.permissions).toEqual([...HELPDESK_PERMISSIONS]);
  });

  test("user.role counts only when the admin plugin owns it", async () => {
    // Here `role` is a field users may set themselves. It must not grant anything.
    const spoofable = await createAuth(
      {},
      { user: { additionalFields: { role: { type: "string", required: false } } } },
    );
    const signUpAs = await http(spoofable, "POST", "/sign-up/email", {
      body: { email: "evil@example.com", password: "password1234", name: "E", role: "admin" },
    });
    expect(signUpAs.json.user.role).toBe("admin");
    const cookie = signUpAs.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const headers = new Headers({ cookie });
    expect(await codeOf(spoofable.api.getHelpdeskAgent({ headers }))).toBe("HELPDESK_FORBIDDEN");

    const database = new Database(":memory:");
    const owned = betterAuth({
      baseURL: "http://localhost:3000",
      secret: "test-secret-that-is-long-enough-for-better-auth",
      database,
      emailAndPassword: { enabled: true },
      logger: { disabled: true },
      plugins: [admin(), helpdesk()],
    });
    await (await getMigrations(owned.options)).runMigrations();
    const user = await signUp(owned);
    expect(await codeOf(owned.api.getHelpdeskAgent({ headers: user.headers }))).toBe(
      "HELPDESK_FORBIDDEN",
    );
    database.run("UPDATE user SET role = 'admin' WHERE id = ?", [user.id]);
    const me = await owned.api.getHelpdeskAgent({ headers: user.headers });
    expect(me.permissions).toContain("helpdesk:admin");
  });
});

test("of two updates that read the same version, the later write is a conflict", async () => {
  // Holds both updates in the before hook until each has read the ticket.
  let waiting = 0;
  let release = () => {};
  const bothRead = new Promise<void>((resolve) => {
    release = resolve;
  });
  const auth = await createAuth({
    agents: { resolveRoles: () => "admin" },
    hooks: {
      beforeTicketUpdate: () => {
        if (++waiting === 2) release();
        return bothRead;
      },
    },
  });
  const { headers } = await signUp(auth);
  const { contact } = await auth.api.createHelpdeskContact({
    body: { email: "c@example.com" },
    headers,
  });
  const { ticket } = await auth.api.createHelpdeskTicket({
    body: { contactId: contact.id, subject: "S", body: "B" },
    headers,
  });
  const update = (subject: string) =>
    auth.api.updateHelpdeskTicket({ body: { ticketId: ticket.id, subject }, headers });
  const results = await Promise.allSettled([update("a"), update("b")]);
  expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
  const rejected = results.find((result) => result.status === "rejected");
  expect(rejected?.reason.body.code).toBe("TICKET_CONFLICT");
});

describe("before hooks", () => {
  const withHook = async (fail: () => void) => {
    const auth = await createAuth({
      agents: { resolveRoles: () => "admin" },
      hooks: { beforeTicketCreate: fail, beforeTicketUpdate: fail, beforeMessageSend: fail },
    });
    const { headers } = await signUp(auth);
    const { contact } = await auth.api.createHelpdeskContact({
      body: { email: "c@example.com" },
      headers,
    });
    const create = () =>
      auth.api.createHelpdeskTicket({
        body: { contactId: contact.id, subject: "S", body: "B" },
        headers,
      });
    return { auth, headers, create };
  };

  test("reject every guarded operation, and nothing is written", async () => {
    let reject = false;
    const { auth, headers, create } = await withHook(() => {
      if (reject) throw new HelpdeskError("OPERATION_REJECTED", "Not today");
    });
    const { ticket, conversation } = await create();
    reject = true;
    const body = { ticketId: ticket.id, subject: "Changed" };
    expect(await codeOf(create())).toBe("OPERATION_REJECTED");
    expect(await codeOf(auth.api.updateHelpdeskTicket({ body, headers }))).toBe(
      "OPERATION_REJECTED",
    );
    const message = { conversationId: conversation.id, body: "x" };
    expect(await codeOf(auth.api.sendHelpdeskMessage({ body: message, headers }))).toBe(
      "OPERATION_REJECTED",
    );
    expect((await auth.api.listHelpdeskTickets({ query: {}, headers })).items).toEqual([ticket]);
  });

  test("an unexpected error aborts without leaking its message", async () => {
    let broken = false;
    const { auth, headers } = await withHook(() => {
      if (broken) throw new Error("connect postgres://root:hunter2@db");
    });
    broken = true;
    const { items } = await auth.api.listHelpdeskContacts({ query: {}, headers });
    const response = await http(auth, "POST", "/helpdesk/ticket/create", {
      headers,
      body: { contactId: items[0]?.id, subject: "S", body: "B" },
    });
    expect(response).toMatchObject({ status: 500, json: { code: "HOOK_FAILED" } });
    expect(response.text).not.toContain("hunter2");
  });
});

describe("configuration", () => {
  test("rejects unusable options at startup", async () => {
    expect(() => helpdesk({ agents: { roleMapping: { member: "typo" } } })).toThrow(/typo/);
    expect(() => helpdesk({ tenancy: "organization", agents: { userIds: ["u"] } })).toThrow(
      /every organization/,
    );
    expect(() => helpdesk({ outbox: { maxAttempts: 0 } })).toThrow(/positive integer/);
  });

  test("tables can be renamed", async () => {
    const auth = await createAuth({
      agents: { resolveRoles: () => "admin" },
      schema: { helpdeskContact: { modelName: "support_contact", fields: { name: "full_name" } } },
    });
    const { headers } = await signUp(auth);
    const { contact } = await auth.api.createHelpdeskContact({
      body: { email: "c@example.com", name: "Ada" },
      headers,
    });
    await auth.api.createHelpdeskTicket({
      body: { contactId: contact.id, subject: "S", body: "B" },
      headers,
    });
    const database = auth.options.database as unknown as Database;
    expect(database.query("SELECT full_name FROM support_contact").all()).toEqual([
      { full_name: "Ada" },
    ]);
  });
});
