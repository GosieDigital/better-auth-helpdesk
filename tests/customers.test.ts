import type { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import {
  codeOf,
  createAuth,
  createOrganization,
  http,
  signUp,
  type TestAuth,
  type TestUser,
} from "./harness.js";

const withToken = (token: string | null) => new Headers({ "x-helpdesk-token": token ?? "" });

describe("customers", () => {
  let auth: TestAuth;
  let agent: TestUser;

  beforeAll(async () => {
    auth = await createAuth({
      customers: { allowAnonymous: true },
      agents: { resolveRoles: ({ user }) => (user.email.startsWith("agent") ? "agent" : null) },
    });
    agent = await signUp(auth, "agent@example.com");
  });

  const submit = async (email = "visitor@example.com") => {
    const response = await http(auth, "POST", "/helpdesk/customer/ticket/create", {
      body: { email, subject: "Where is my order?", body: "It is late" },
    });
    expect(response.status).toBe(200);
    return response;
  };

  test("a visitor without an account files a ticket and follows it with the token", async () => {
    const { json: created, headers } = await submit();
    expect(headers.get("cache-control")).toContain("no-store");
    const token = withToken(created.accessToken);

    await auth.api.sendHelpdeskMessage({
      body: { conversationId: created.conversation.id, body: "It ships today" },
      headers: agent.headers,
    });
    await auth.api.sendHelpdeskMessage({
      body: {
        conversationId: created.conversation.id,
        body: "Customer is grumpy",
        visibility: "internal",
      },
      headers: agent.headers,
    });
    const reply = await http(auth, "POST", "/helpdesk/customer/message/send", {
      headers: token,
      body: { conversationId: created.conversation.id, body: "Thanks!" },
    });
    expect(reply.status).toBe(200);

    const thread = await http(
      auth,
      "GET",
      `/helpdesk/customer/message/list?conversationId=${created.conversation.id}`,
      { headers: token },
    );
    expect(thread.json.items.map((m: { body: string }) => m.body)).toEqual([
      "It is late",
      "It ships today",
      "Thanks!",
    ]);
    expect(thread.text).not.toContain("grumpy");
  });

  test("customer responses expose only the allow-listed fields", async () => {
    const { json, text } = await submit();
    expect(Object.keys(json.ticket).sort()).toEqual(
      ["closedAt", "createdAt", "id", "number", "status", "subject"].sort(),
    );
    for (const secret of ["scopeKey", "assigneeId", "dedupeKey", "tokenHash", "contactId"]) {
      expect(text).not.toContain(secret);
    }
  });

  test("a customer's message has exactly the allow-listed fields, in the list and after sending", async () => {
    const { json: created } = await submit();
    const conversationId = created.conversation.id as string;
    for (const visibility of ["public", "internal"] as const) {
      await auth.api.sendHelpdeskMessage({
        body: { conversationId, body: visibility, visibility },
        headers: agent.headers,
      });
    }
    const headers = withToken(created.accessToken);
    const sent = await http(auth, "POST", "/helpdesk/customer/message/send", {
      headers,
      body: { conversationId, body: "Thanks!" },
    });
    const listed = await http(
      auth,
      "GET",
      `/helpdesk/customer/message/list?conversationId=${conversationId}`,
      { headers },
    );
    expect(listed.json.items.map(({ body }: { body: string }) => body)).toEqual([
      "It is late",
      "public",
      "Thanks!",
    ]);
    for (const message of [sent.json.message, ...listed.json.items]) {
      expect(Object.keys(message).sort()).toEqual(
        ["authorType", "body", "conversationId", "createdAt", "id"].sort(),
      );
    }
  });

  test("a token opens its own ticket and nothing else, even for the same address", async () => {
    const first = (await submit("same@example.com")).json;
    const second = (await submit("same@example.com")).json;
    const headers = withToken(first.accessToken);
    const get = (path: string) => http(auth, "GET", `/helpdesk/customer/${path}`, { headers });

    expect((await get(`ticket/get?ticketId=${first.ticket.id}`)).status).toBe(200);
    expect((await get(`ticket/get?ticketId=${second.ticket.id}`)).json.code).toBe(
      "TICKET_NOT_FOUND",
    );
    expect((await get(`message/list?conversationId=${second.conversation.id}`)).json.code).toBe(
      "CONVERSATION_NOT_FOUND",
    );
    expect((await get("ticket/list")).json.code).toBe("HELPDESK_FORBIDDEN");
    const reply = await http(auth, "POST", "/helpdesk/customer/message/send", {
      headers,
      body: { conversationId: second.conversation.id, body: "x" },
    });
    expect(reply.json.code).toBe("CONVERSATION_NOT_FOUND");
  });

  test("a token does not open agent endpoints", async () => {
    const { json } = await submit();
    const response = await http(auth, "GET", `/helpdesk/ticket/get?ticketId=${json.ticket.id}`, {
      headers: withToken(json.accessToken),
    });
    expect(response.status).toBe(401);
  });

  test("wrong, expired and revoked tokens are refused", async () => {
    const { json } = await submit();
    const ticketId = json.ticket.id as string;
    const read = async (token: string) =>
      (
        await http(auth, "GET", `/helpdesk/customer/ticket/get?ticketId=${ticketId}`, {
          headers: withToken(token),
        })
      ).status;
    expect(await read("forged")).toBe(401);

    const { accessToken } = await auth.api.issueHelpdeskAccessToken({ body: { ticketId } });
    expect([await read(accessToken), await read(json.accessToken)]).toEqual([200, 200]);

    await auth.api.revokeHelpdeskAccessTokens({ body: { ticketId } });
    expect([await read(accessToken), await read(json.accessToken)]).toEqual([401, 401]);

    const fresh = (await auth.api.issueHelpdeskAccessToken({ body: { ticketId } })).accessToken;
    const database = auth.options.database as unknown as Database;
    database.run('UPDATE helpdeskAccessToken SET "expiresAt" = ? WHERE "ticketId" = ?', [
      new Date(Date.now() - 1000).toISOString(),
      ticketId,
    ]);
    expect(await read(fresh)).toBe(401);
  });

  test("only a hash of the token is stored", async () => {
    const { json } = await submit();
    const database = auth.options.database as unknown as Database;
    const rows = JSON.stringify(database.query("SELECT * FROM helpdeskAccessToken").all());
    expect(rows).not.toContain(json.accessToken);
  });

  test("a signed-in customer sees their own tickets and no one else's", async () => {
    const [alice, bob] = [await signUp(auth), await signUp(auth)];
    const file = (user: TestUser) =>
      auth.api.createHelpdeskCustomerTicket({
        // The typed address is ignored: a session decides who the contact is.
        body: { subject: "S", body: "B", email: "spoofed@example.com" },
        headers: user.headers,
      });
    const mine = await file(alice);
    const theirs = await file(bob);
    expect(mine.accessToken).toBeNull();

    const { items } = await auth.api.listHelpdeskCustomerTickets({
      query: {},
      headers: alice.headers,
    });
    expect(items.map((ticket) => ticket.id)).toEqual([mine.ticket.id]);
    expect(
      await codeOf(
        auth.api.getHelpdeskCustomerTicket({
          query: { ticketId: theirs.ticket.id },
          headers: alice.headers,
        }),
      ),
    ).toBe("TICKET_NOT_FOUND");

    const { items: contacts } = await auth.api.listHelpdeskContacts({
      query: { email: alice.email },
      headers: agent.headers,
    });
    expect(contacts).toMatchObject([{ userId: alice.id, emailVerified: false }]);
  });

  test("a visitor typing a user's address does not reach that user's contact", async () => {
    const victim = await signUp(auth);
    await auth.api.createHelpdeskCustomerTicket({
      body: { subject: "Real", body: "B" },
      headers: victim.headers,
    });
    await submit(victim.email);
    const { items } = await auth.api.listHelpdeskCustomerTickets({
      query: {},
      headers: victim.headers,
    });
    expect(items.map((ticket) => ticket.subject)).toEqual(["Real"]);
  });

  test("a customer reply reopens a resolved ticket but not a closed one", async () => {
    const { json } = await submit();
    const set = (status: "resolved" | "closed") =>
      auth.api.updateHelpdeskTicket({
        body: { ticketId: json.ticket.id, status },
        headers: agent.headers,
      });
    const reply = () =>
      http(auth, "POST", "/helpdesk/customer/message/send", {
        headers: withToken(json.accessToken),
        body: { conversationId: json.conversation.id, body: "Still broken" },
      });
    await set("resolved");
    expect((await reply()).json.ticket.status).toBe("open");
    await set("closed");
    expect(await reply()).toMatchObject({ status: 409, json: { code: "TICKET_CLOSED" } });
  });

  test("anonymous submission is off by default", async () => {
    const closed = await createAuth({ agents: { resolveRoles: () => null } });
    const response = await http(closed, "POST", "/helpdesk/customer/ticket/create", {
      body: { email: "v@example.com", subject: "S", body: "B" },
    });
    expect(response.status).toBe(401);
  });

  test("canSubmit decides, and an organization accepts nobody without it", async () => {
    const options = { tenancy: "organization", customers: { allowAnonymous: true } } as const;
    const post = (on: TestAuth, organizationId?: string) =>
      http(on, "POST", "/helpdesk/customer/ticket/create", {
        body: { organizationId, email: "v@example.com", subject: "S", body: "B" },
      });

    const silent = await createAuth(options);
    const org = await createOrganization(silent, "silent");
    expect((await post(silent, org.id)).json.code).toBe("SUBMISSION_NOT_ALLOWED");

    let allowed = "";
    const open = await createAuth({
      ...options,
      customers: { allowAnonymous: true, canSubmit: ({ scope }) => scope.id === allowed },
    });
    const [yes, no] = [await createOrganization(open, "yes"), await createOrganization(open, "no")];
    allowed = yes.id;
    expect((await post(open, yes.id)).status).toBe(200);
    expect((await post(open, no.id)).json.code).toBe("SUBMISSION_NOT_ALLOWED");
    expect((await post(open, "missing")).json.code).toBe("SUBMISSION_NOT_ALLOWED");
    expect((await post(open)).json.code).toBe("ORGANIZATION_REQUIRED");
  });

  test("trusted server code can ingest mail, and a redelivered mail is not a new ticket", async () => {
    const mail = {
      email: "Mail@Example.com",
      name: "Mail User",
      subject: "By mail",
      body: "Hello",
      channel: "email",
      idempotencyKey: "<message-id-1@example.com>",
    };
    const first = await auth.api.ingestHelpdeskTicket({ body: mail });
    const again = await auth.api.ingestHelpdeskTicket({ body: mail });
    expect(again.ticket.id).toBe(first.ticket.id);
    expect(first.conversation.channel).toBe("email");

    const { message } = await auth.api.ingestHelpdeskMessage({
      body: { conversationId: first.conversation.id, body: "One more thing" },
    });
    expect(message).toMatchObject({
      authorType: "contact",
      authorContactId: first.ticket.contactId,
    });
  });

  test("server-only operations have no HTTP route", async () => {
    for (const [name, endpoint] of Object.entries(auth.api)) {
      if (!/^(ingest|issue|revoke|sweep|purge)Helpdesk/.test(name)) continue;
      expect((endpoint as { path?: string }).path).toBeUndefined();
    }
    const response = await http(auth, "POST", "/helpdesk/outbox/sweep", { body: {} });
    expect(response.status).toBe(404);
  });
});

test("rate limits public submissions", async () => {
  const auth = await createAuth(
    { customers: { allowAnonymous: true }, agents: { resolveRoles: () => null } },
    { rateLimit: { enabled: true } },
  );
  const statuses = [];
  for (let i = 0; i < 6; i++) {
    const { status } = await http(auth, "POST", "/helpdesk/customer/ticket/create", {
      headers: new Headers({ "x-forwarded-for": "203.0.113.7" }),
      body: { email: "v@example.com", subject: "S", body: "B" },
    });
    statuses.push(status);
  }
  expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
});
