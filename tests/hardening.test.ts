import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { APIError } from "better-auth/api";
import { codeOf, createAuth, createOrganization, http, signUp } from "./harness.js";

const everyoneIsAgent = { agents: { resolveRoles: () => "agent" } };

describe("found in the 0.0.1 security review", () => {
  test("refuses ids that SQLite hands out again after a deletion", async () => {
    // A new user would otherwise inherit the tickets of the deleted one.
    const serial = createAuth({}, { advanced: { database: { generateId: "serial" } } });
    expect(await codeOf(serial)).toContain("reuses");
  });

  test("an internal note leaves no trace in what the customer sees", async () => {
    const auth = await createAuth(everyoneIsAgent);
    const { headers } = await signUp(auth);
    const { ticket, conversation } = await auth.api.createHelpdeskCustomerTicket({
      body: { subject: "S", body: "B" },
      headers,
    });
    const view = async () =>
      JSON.stringify([
        await auth.api.getHelpdeskCustomerTicket({ query: { ticketId: ticket.id }, headers }),
        await auth.api.listHelpdeskCustomerTickets({ query: {}, headers }),
      ]);
    const before = await view();
    await Bun.sleep(5);
    await auth.api.sendHelpdeskMessage({
      body: { conversationId: conversation.id, body: "note", visibility: "internal" },
      headers,
    });
    expect(await view()).toBe(before);
  });

  test("an internal note does not reorder the customer's list", async () => {
    const auth = await createAuth(everyoneIsAgent);
    const { headers } = await signUp(auth);
    const file = async (subject: string) => {
      await Bun.sleep(5);
      return auth.api.createHelpdeskCustomerTicket({ body: { subject, body: "B" }, headers });
    };
    const older = await file("older");
    await file("newer");
    await Bun.sleep(5);
    await auth.api.sendHelpdeskMessage({
      body: { conversationId: older.conversation.id, body: "note", visibility: "internal" },
      headers,
    });
    const { items } = await auth.api.listHelpdeskCustomerTickets({ query: {}, headers });
    expect(items.map((ticket) => ticket.subject)).toEqual(["newer", "older"]);
  });

  test("a customer cannot tell an existing organization from a missing one", async () => {
    const auth = await createAuth({ tenancy: "organization" });
    const org = await createOrganization(auth, "acme");
    const { headers } = await signUp(auth);
    const list = (organizationId: string) =>
      codeOf(auth.api.listHelpdeskCustomerTickets({ query: { organizationId }, headers }));
    expect([await list(org.id), await list("missing")]).toEqual([
      "CONTACT_NOT_FOUND",
      "CONTACT_NOT_FOUND",
    ]);
  });

  test("a revoked session is refused although the cookie cache still holds it", async () => {
    const auth = await createAuth(everyoneIsAgent, {
      session: { cookieCache: { enabled: true, maxAge: 300 } },
    });
    const user = await signUp(auth);
    const file = () =>
      auth.api.createHelpdeskCustomerTicket({
        body: { subject: "S", body: "B" },
        headers: user.headers,
      });
    await file();
    (auth.options.database as unknown as Database).run("DELETE FROM session");
    expect(await codeOf(file)).toBe("HELPDESK_UNAUTHORIZED");
    expect(
      await codeOf(auth.api.listHelpdeskCustomerTickets({ query: {}, headers: user.headers })),
    ).toBe("HELPDESK_UNAUTHORIZED");
  });

  test("no response may be stored by a cache", async () => {
    const auth = await createAuth(everyoneIsAgent);
    const { headers } = await signUp(auth);
    for (const path of ["agent/me", "ticket/list", "contact/list"]) {
      const response = await http(auth, "GET", `/helpdesk/${path}`, { headers });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
    // Whatever is added later must do the same.
    for (const endpoint of Object.values(auth.api)) {
      const { path, options } = endpoint as {
        path?: string;
        options: { metadata?: { noStore?: boolean } };
      };
      if (path?.startsWith("/helpdesk/")) {
        expect([path, options.metadata?.noStore]).toEqual([path, true]);
      }
    }
  });

  test("only Better Auth's own APIError passes from a before hook to the caller", async () => {
    let thrown: Error = new APIError("BAD_REQUEST", { code: "MINE", message: "no" });
    const auth = await createAuth({
      ...everyoneIsAgent,
      hooks: {
        beforeTicketCreate() {
          throw thrown;
        },
      },
    });
    const { headers } = await signUp(auth);
    const file = () =>
      auth.api.createHelpdeskCustomerTicket({ body: { subject: "S", body: "B" }, headers });
    expect(await codeOf(file)).toBe("MINE");
    thrown = Object.assign(new Error("sk-secret"), { name: "APIError", body: { code: "LEAK" } });
    expect(await codeOf(file)).toBe("HOOK_FAILED");
  });

  test("a signed-in customer's contact follows their current address", async () => {
    const auth = await createAuth(everyoneIsAgent);
    const { id, headers } = await signUp(auth, "old@example.com");
    const file = () =>
      auth.api.createHelpdeskCustomerTicket({ body: { subject: "S", body: "B" }, headers });
    await file();
    (auth.options.database as unknown as Database).run(
      "UPDATE user SET email = 'new@example.com', \"emailVerified\" = 1 WHERE id = ?",
      [id],
    );
    await file();
    const { items } = await auth.api.listHelpdeskContacts({ query: {}, headers });
    expect(items).toMatchObject([{ email: "new@example.com", emailVerified: true, userId: id }]);
  });

  test("creating a contact does not reveal one to a role that cannot read contacts", async () => {
    const auth = await createAuth({
      agents: { resolveRoles: () => "intake" },
      roles: { intake: ["contact:create"] },
    });
    const { headers } = await signUp(auth);
    expect(
      await codeOf(
        auth.api.createHelpdeskContact({ body: { email: "someone@example.com" }, headers }),
      ),
    ).toBe("HELPDESK_FORBIDDEN");
  });

  test("subjects and names cannot smuggle line breaks into mail headers", async () => {
    const auth = await createAuth({ customers: { allowAnonymous: true }, ...everyoneIsAgent });
    const post = (body: object) =>
      http(auth, "POST", "/helpdesk/customer/ticket/create", {
        body: { email: "v@example.com", subject: "S", body: "Two\nlines", ...body },
      });
    expect((await post({})).status).toBe(200);
    expect((await post({ subject: "s\r\nBcc: evil@example.com" })).status).toBe(400);
    expect((await post({ name: "n\nx" })).status).toBe(400);

    // Better Auth accepts them in a user's name.
    const { id, headers } = await signUp(auth);
    (auth.options.database as unknown as Database).run("UPDATE user SET name = ? WHERE id = ?", [
      "Eve\r\nBcc: x@example.com",
      id,
    ]);
    await auth.api.createHelpdeskCustomerTicket({ body: { subject: "S", body: "B" }, headers });
    const { items } = await auth.api.listHelpdeskContacts({ query: {}, headers });
    expect(items.map((contact) => contact.name)).toContain("Eve Bcc: x@example.com");
  });
});

describe("found in the 0.0.2 reliability review", () => {
  test("changing a ticket does not show it to a role that cannot read tickets", async () => {
    const auth = await createAuth({
      agents: { resolveRoles: () => "writer" },
      roles: {
        writer: ["ticket:update", "ticket:assign", "message:create", "message:create-internal"],
      },
    });
    const { headers } = await signUp(auth);
    const { ticket, conversation } = await auth.api.createHelpdeskCustomerTicket({
      body: { subject: "S", body: "B" },
      headers,
    });
    const { api } = auth;
    const message = { conversationId: conversation.id, body: "B" };
    for (const call of [
      () => api.updateHelpdeskTicket({ body: { ticketId: ticket.id }, headers }),
      () => api.assignHelpdeskTicket({ body: { ticketId: ticket.id }, headers }),
      () => api.sendHelpdeskMessage({ body: message, headers }),
      () => api.sendHelpdeskMessage({ body: { ...message, visibility: "internal" }, headers }),
    ]) {
      expect(await codeOf(call)).toBe("HELPDESK_FORBIDDEN");
    }
    // Their own conversation, as a customer, is not affected.
    await api.sendHelpdeskCustomerMessage({ body: message, headers });
  });

  test("a visitor's token stops working when the organization is deleted", async () => {
    const auth = await createAuth({
      tenancy: "organization",
      customers: { allowAnonymous: true, canSubmit: () => true },
    });
    const org = await createOrganization(auth, "acme");
    const other = await createOrganization(auth, "other");
    const file = (organizationId: string) =>
      auth.api.createHelpdeskCustomerTicket({
        body: { organizationId, email: "v@example.com", subject: "S", body: "B" },
      });
    const [mine, theirs] = [await file(org.id), await file(other.id)];
    const read = ({ ticket, accessToken }: Awaited<ReturnType<typeof file>>) =>
      auth.api.getHelpdeskCustomerTicket({
        query: { ticketId: ticket.id },
        headers: new Headers({ "x-helpdesk-token": accessToken ?? "" }),
      });
    expect((await read(mine)).id).toBe(mine.ticket.id);
    // Before the host has called purgeHelpdeskOrganization.
    await auth.api.deleteOrganization({
      body: { organizationId: org.id },
      headers: org.owner.headers,
    });
    expect(await codeOf(read(mine))).toBe("HELPDESK_UNAUTHORIZED");
    expect((await read(theirs)).id).toBe(theirs.ticket.id);
  });

  test("a made-up cursor shows a customer nothing but their own public data", async () => {
    const auth = await createAuth(everyoneIsAgent);
    const [ada, eve] = [await signUp(auth), await signUp(auth)];
    const file = (headers: Headers, subject: string) =>
      auth.api.createHelpdeskCustomerTicket({ body: { subject, body: subject }, headers });
    const foreign = await file(ada.headers, "of Ada");
    const own = await file(eve.headers, "of Eve");
    const conversationId = own.conversation.id;
    const { message: note } = await auth.api.sendHelpdeskMessage({
      body: { conversationId, body: "note", visibility: "internal" },
      headers: ada.headers,
    });
    const cursor = (...position: [string, string, number]) =>
      btoa(encodeURIComponent(JSON.stringify(position)));
    for (const id of [foreign.ticket.id, note.id, "anything"]) {
      for (const [shift, count] of [
        [-60_000, 0],
        [60_000, 1],
      ] as const) {
        const tickets = await auth.api.listHelpdeskCustomerTickets({
          query: { cursor: cursor("createdAt:desc", id, Date.now() + shift) },
          headers: eve.headers,
        });
        expect(tickets.items.map(({ subject }) => subject)).toEqual(["of Eve"].slice(0, count));
        const messages = await auth.api.listHelpdeskCustomerMessages({
          query: { conversationId, cursor: cursor("createdAt:asc", id, Date.now() - shift) },
          headers: eve.headers,
        });
        expect(messages.items.map(({ body }) => body)).toEqual(["of Eve"].slice(0, count));
      }
    }
  });

  test("a token of the other tenancy mode is refused", async () => {
    const database = new Database(":memory:");
    const customers = { allowAnonymous: true, canSubmit: () => true };
    const single = await createAuth({ customers }, { database });
    const multi = await createAuth({ customers, tenancy: "organization" }, { database });
    const { id: organizationId } = await createOrganization(multi, "acme");
    for (const [from, to, scope] of [
      [single, multi, {}],
      [multi, single, { organizationId }],
    ] as const) {
      const { ticket, accessToken } = await from.api.createHelpdeskCustomerTicket({
        body: { ...scope, email: "v@example.com", subject: "S", body: "B" },
      });
      const read = (auth: typeof single) =>
        auth.api.getHelpdeskCustomerTicket({
          query: { ticketId: ticket.id },
          headers: new Headers({ "x-helpdesk-token": accessToken ?? "" }),
        });
      expect((await read(from)).id).toBe(ticket.id);
      expect(await codeOf(read(to))).toBe("HELPDESK_UNAUTHORIZED");
    }
  });
});

describe("missed by the tests of 0.0.3", () => {
  test("an agent's revoked session is refused although the cookie cache still holds it", async () => {
    const auth = await createAuth(everyoneIsAgent, {
      session: { cookieCache: { enabled: true, maxAge: 300 } },
    });
    const { headers } = await signUp(auth);
    const { ticket } = await auth.api.ingestHelpdeskTicket({
      body: { email: "c@example.com", subject: "S", body: "B" },
    });
    const statuses = async () => [
      (await http(auth, "GET", `/helpdesk/ticket/get?ticketId=${ticket.id}`, { headers })).status,
      (
        await http(auth, "POST", "/helpdesk/ticket/update", {
          headers,
          body: { ticketId: ticket.id, priority: "high" },
        })
      ).status,
    ];
    expect(await statuses()).toEqual([200, 200]);
    (auth.options.database as unknown as Database).run("DELETE FROM session");
    // Better Auth itself still accepts the cookie, or this would prove nothing.
    expect(await auth.api.getSession({ headers })).not.toBeNull();
    expect(await statuses()).toEqual([401, 401]);
  });

  test("an agent's idempotency key counts for each organization separately", async () => {
    const auth = await createAuth({ tenancy: "organization" });
    const [here, there] = [
      await createOrganization(auth, "here"),
      await createOrganization(auth, "there"),
    ];
    // The same person: the key belongs to its user as well, which would hide the mistake.
    const { headers } = await there.join("admin", here.owner);
    const contactIn = async (organizationId: string) =>
      (
        await auth.api.createHelpdeskContact({
          body: { organizationId, email: "c@example.com" },
          headers,
        })
      ).contact.id;
    const contacts = { [here.id]: await contactIn(here.id), [there.id]: await contactIn(there.id) };
    const file = async (organizationId: string) =>
      (
        await auth.api.createHelpdeskTicket({
          body: {
            organizationId,
            contactId: contacts[organizationId] as string,
            subject: "S",
            body: "B",
            idempotencyKey: "same-key",
          },
          headers,
        })
      ).ticket;
    const [mine, theirs] = [await file(here.id), await file(there.id)];
    expect(theirs.id).not.toBe(mine.id);
    expect([mine.contactId, theirs.contactId]).toEqual([
      contacts[here.id] as string,
      contacts[there.id] as string,
    ]);
    expect([(await file(here.id)).id, (await file(there.id)).id]).toEqual([mine.id, theirs.id]);
  });

  test("a mail that reaches two organizations is a ticket in both", async () => {
    const auth = await createAuth({ tenancy: "organization" });
    const [here, there] = [
      await createOrganization(auth, "here"),
      await createOrganization(auth, "there"),
    ];
    const deliver = async (organizationId: string) =>
      (
        await auth.api.ingestHelpdeskTicket({
          body: {
            organizationId,
            email: "c@example.com",
            subject: "S",
            body: "B",
            idempotencyKey: "<message-id@example.com>",
          },
        })
      ).ticket;
    const [mine, theirs] = [await deliver(here.id), await deliver(there.id)];
    expect(theirs.id).not.toBe(mine.id);
    for (const [{ id: organizationId, owner }, ticket] of [
      [here, mine],
      [there, theirs],
    ] as const) {
      const { items } = await auth.api.listHelpdeskTickets({
        query: { organizationId },
        headers: owner.headers,
      });
      expect(items.map(({ id }) => id)).toEqual([ticket.id]);
      expect((await deliver(organizationId)).id).toBe(ticket.id);
    }
  });
});
