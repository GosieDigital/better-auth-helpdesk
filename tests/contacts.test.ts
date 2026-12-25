import type { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { HelpdeskError, type HelpdeskEvent, type HelpdeskOptions } from "../src/index.js";
import {
  codeOf,
  createAuth,
  createOrganization,
  http,
  repositoryOf,
  signUp,
  type TestAuth,
  type TestUser,
} from "./harness.js";

const SCOPE = { type: "instance", id: "default" } as const;
const withToken = (token: string | null) => new Headers({ "x-helpdesk-token": token ?? "" });

describe("contacts", () => {
  let auth: TestAuth;
  let boss: TestUser;
  let events: HelpdeskEvent[];
  let before: () => void | Promise<void>;

  const start = async (options: HelpdeskOptions = {}) => {
    events = [];
    before = () => {};
    const record = (event: HelpdeskEvent) => void events.push(event);
    auth = await createAuth({
      agents: { resolveRoles: ({ user }) => user.email.split(".")[0] ?? null },
      customers: { allowAnonymous: true },
      hooks: {
        afterContactUpdate: record,
        afterContactMerge: record,
        afterContactDelete: record,
        afterContactExport: record,
        beforeContactMerge: () => before(),
        beforeContactDelete: () => before(),
      },
      ...options,
    });
    boss = await signUp(auth, `admin.${crypto.randomUUID()}@example.com`);
  };
  beforeEach(() => start());

  const visitor = async (email = `${crypto.randomUUID()}@example.com`) => {
    const { json } = await http(auth, "POST", "/helpdesk/customer/ticket/create", {
      body: { email, subject: "S", body: "Hello", name: "Vic" },
    });
    const ticket = await auth.api.getHelpdeskTicket({
      query: { ticketId: json.ticket.id },
      headers: boss.headers,
    });
    return { email, ticket, conversationId: json.conversation.id, token: json.accessToken };
  };
  const read = async ({ ticket, token }: Awaited<ReturnType<typeof visitor>>) => {
    const path = `/helpdesk/customer/ticket/get?ticketId=${ticket.id}`;
    return (await http(auth, "GET", path, { headers: withToken(token) })).status;
  };
  const get = (contactId: string) =>
    auth.api.getHelpdeskContact({ query: { contactId }, headers: boss.headers });
  const update = (body: {
    contactId: string;
    name?: string | null;
    email?: string;
    expectedVersion?: number;
  }) => auth.api.updateHelpdeskContact({ body, headers: boss.headers });
  const merge = (sourceId: string, targetId: string) =>
    auth.api.mergeHelpdeskContacts({ body: { sourceId, targetId }, headers: boss.headers });
  const remove = (contactId: string, mode: "anonymize" | "erase") =>
    auth.api.deleteHelpdeskContact({ body: { contactId, mode }, headers: boss.headers });
  const messages = async (conversationId: string) =>
    (await auth.api.listHelpdeskMessages({ query: { conversationId }, headers: boss.headers }))
      .items;

  describe("update", () => {
    test("a new name keeps the identity and the tokens", async () => {
      const one = await visitor();
      const { contactId } = one.ticket;
      const updated = await update({ contactId, name: "New" });
      expect(updated).toMatchObject({ name: "New", email: one.email });
      expect(await read(one)).toBe(200);
      expect((await update({ contactId, name: null })).name).toBeNull();
      expect(events.map(({ data }) => data)).toEqual([
        { contactId, changed: ["name"] },
        { contactId, changed: ["name"] },
      ]);
    });

    test("a new address is another identity: unverified, and without the old tokens", async () => {
      const one = await visitor();
      const { contactId } = one.ticket;
      const updated = await update({ contactId, email: "New@Example.com" });
      expect(updated).toMatchObject({ email: "new@example.com", emailVerified: false });
      expect(await read(one)).toBe(401);
      expect((await visitor("new@example.com")).ticket.contactId).toBe(contactId);
      expect((await visitor(one.email)).ticket.contactId).not.toBe(contactId);
    });

    test("does not take an address that another contact has", async () => {
      const [one, two] = [await visitor(), await visitor()];
      const { contactId } = one.ticket;
      expect(await codeOf(update({ contactId, email: two.email }))).toBe("CONTACT_CONFLICT");
      expect(await get(contactId)).toMatchObject({ email: one.email });
      expect(await read(one)).toBe(200);
    });

    test("does nothing if nothing changes, and tells who is late", async () => {
      const { ticket, email } = await visitor();
      const { contactId } = ticket;
      const { version } = await get(contactId);
      expect((await update({ contactId, email, name: "Vic" })).version).toBe(version);
      expect(events).toEqual([]);
      await update({ contactId, name: "A", expectedVersion: version });
      expect(await codeOf(update({ contactId, name: "B", expectedVersion: version }))).toBe(
        "CONTACT_CONFLICT",
      );
    });

    test("leaves a contact to the account it belongs to", async () => {
      const user = await signUp(auth);
      const { ticket } = await auth.api.createHelpdeskCustomerTicket({
        body: { subject: "S", body: "B" },
        headers: user.headers,
      });
      const store = await repositoryOf(auth);
      const contactId = (await store.tickets.findById(SCOPE, ticket.id))?.contactId ?? "";
      expect(await codeOf(update({ contactId, name: "X" }))).toBe("CONTACT_MANAGED_BY_ACCOUNT");
    });

    test("a deleted account's contact can be changed, and loses its proof with the address", async () => {
      const user = await signUp(auth);
      const database = auth.options.database as unknown as Database;
      database.run("UPDATE user SET emailVerified = 1 WHERE id = ?", [user.id]);
      await auth.api.createHelpdeskCustomerTicket({
        body: { subject: "S", body: "B" },
        headers: user.headers,
      });
      await (await auth.$context).internalAdapter.deleteUser(user.id);
      const { items } = await auth.api.listHelpdeskContacts({
        query: { email: user.email },
        headers: boss.headers,
      });
      expect(items).toMatchObject([{ userId: null, emailVerified: true }]);
      const contactId = items[0]?.id ?? "";
      expect((await update({ contactId, name: "N" })).emailVerified).toBe(true);
      expect((await update({ contactId, email: "n@example.com" })).emailVerified).toBe(false);
    });

    test("a change of the account reaches the contact although both write at once", async () => {
      const user = await signUp(auth);
      const file = () =>
        auth.api.createHelpdeskCustomerTicket({
          body: { subject: "S", body: "B" },
          headers: user.headers,
        });
      await file();
      await auth.api.updateUser({ body: { name: "Renamed" }, headers: user.headers });
      await Promise.all([file(), file(), file()]);
      const { items } = await auth.api.listHelpdeskContacts({
        query: { email: user.email },
        headers: boss.headers,
      });
      expect(items.map(({ name }) => name)).toEqual(["Renamed"]);
    });
  });

  describe("merge", () => {
    test("moves the tickets, and nobody else becomes the author", async () => {
      const [source, target] = [await visitor(), await visitor()];
      const merged = await merge(source.ticket.contactId, target.ticket.contactId);
      expect(merged).toMatchObject({ id: target.ticket.contactId, email: target.email });
      const ticket = await auth.api.getHelpdeskTicket({
        query: { ticketId: source.ticket.id },
        headers: boss.headers,
      });
      expect(ticket).toEqual({ ...source.ticket, contactId: target.ticket.contactId });
      expect(await messages(source.conversationId)).toMatchObject([
        { authorContactId: source.ticket.contactId },
      ]);
      expect(await get(source.ticket.contactId)).toMatchObject({
        mergedIntoId: target.ticket.contactId,
        email: source.email,
      });
      expect(events).toMatchObject([
        {
          type: "contact.merged",
          actor: { type: "agent", id: boss.id },
          data: {
            sourceId: source.ticket.contactId,
            targetId: target.ticket.contactId,
          },
        },
      ]);
    });

    test("ends the source's tokens and keeps the target's", async () => {
      const [source, target] = [await visitor(), await visitor()];
      await merge(source.ticket.contactId, target.ticket.contactId);
      expect([await read(source), await read(target)]).toEqual([401, 200]);
    });

    test("a token that is stored during the merge opens nothing", async () => {
      const [source, target] = [await visitor(), await visitor()];
      await merge(source.ticket.contactId, target.ticket.contactId);
      // As if it had been written before the merge and committed after it.
      const store = await repositoryOf(auth);
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("late"));
      await store.accessTokens.create(SCOPE, {
        tokenHash: Buffer.from(digest).toString("hex"),
        ticketId: source.ticket.id,
        contactId: source.ticket.contactId,
        expiresAt: new Date(Date.now() + 60_000),
      });
      expect(await read({ ...source, token: "late" })).toBe(401);
    });

    test("is done once, and only between two contacts that are still there", async () => {
      const [a, b, c] = [await visitor(), await visitor(), await visitor()].map(
        ({ ticket }) => ticket.contactId,
      ) as [string, string, string];
      await merge(a, b);
      expect((await merge(a, b)).id).toBe(b);
      expect(events).toHaveLength(1);
      expect(await codeOf(merge(a, c))).toBe("CONTACT_CONFLICT");
      expect(await codeOf(merge(c, a))).toBe("CONTACT_CONFLICT");
      expect(await codeOf(merge(b, a))).toBe("CONTACT_CONFLICT");
      expect(await codeOf(merge(c, c))).toBe("CONTACT_CONFLICT");
      expect(await codeOf(merge("missing", c))).toBe("CONTACT_NOT_FOUND");
      expect(await codeOf(merge(c, "missing"))).toBe("CONTACT_NOT_FOUND");
      await merge(b, c);
      expect((await get(a)).mergedIntoId).toBe(c);
      expect(await codeOf(update({ contactId: a, name: "X" }))).toBe("CONTACT_NOT_FOUND");
      expect(await codeOf(remove(a, "erase"))).toBe("CONTACT_NOT_FOUND");
    });

    test("does not give one account the tickets of another", async () => {
      const [user, other] = [await signUp(auth), await visitor()];
      const { ticket } = await auth.api.createHelpdeskCustomerTicket({
        body: { subject: "S", body: "B" },
        headers: user.headers,
      });
      const store = await repositoryOf(auth);
      const contactId = (await store.tickets.findById(SCOPE, ticket.id))?.contactId ?? "";
      expect(await codeOf(merge(contactId, other.ticket.contactId))).toBe(
        "CONTACT_MANAGED_BY_ACCOUNT",
      );
      // The other direction is fine.
      expect((await merge(other.ticket.contactId, contactId)).userId).toBe(user.id);
    });

    test("does not merge what changed after the decision", async () => {
      const [source, target] = [await visitor(), await visitor()];
      const { contactId } = source.ticket;
      before = async () => void (await update({ contactId, email: "someone-else@example.com" }));
      expect(await codeOf(merge(contactId, target.ticket.contactId))).toBe("CONTACT_CONFLICT");
      expect((await get(contactId)).mergedIntoId).toBeNull();
    });

    test("a reply that is on its way during the merge is not written", async () => {
      let meanwhile = async () => {};
      await start({
        customers: { allowAnonymous: true },
        hooks: { beforeMessageSend: () => meanwhile() },
      });
      const [source, target] = [await visitor(), await visitor()];
      meanwhile = async () => void (await merge(source.ticket.contactId, target.ticket.contactId));
      const { json } = await http(auth, "POST", "/helpdesk/customer/message/send", {
        headers: withToken(source.token),
        body: { conversationId: source.conversationId, body: "Late" },
      });
      expect(json.code).toBe("CONVERSATION_NOT_FOUND");
      expect(await messages(source.conversationId)).toHaveLength(1);
    });

    test("a mail that arrives again gives the old address no new token", async () => {
      const mail = () => ({
        email: `${crypto.randomUUID()}@example.com`,
        subject: "S",
        body: "B",
        idempotencyKey: "<token@example.com>",
        issueAccessToken: true,
      });
      const deliver = (body: ReturnType<typeof mail>) => auth.api.ingestHelpdeskTicket({ body });
      const user = await signUp(auth);
      const { json } = await http(auth, "POST", "/helpdesk/customer/ticket/create", {
        headers: user.headers,
        body: { subject: "S", body: "B" },
      });
      const account = await auth.api.getHelpdeskTicket({
        query: { ticketId: json.ticket.id },
        headers: boss.headers,
      });
      const target = await visitor();
      const changes: ((contactId: string) => Promise<unknown>)[] = [
        (contactId) => update({ contactId, email: `${crypto.randomUUID()}@example.com` }),
        (contactId) => merge(contactId, target.ticket.contactId),
        (contactId) => merge(contactId, account.contactId),
      ];
      for (const change of changes) {
        const body = mail();
        const { ticket } = await deliver(body);
        expect((await deliver(body)).accessToken).toBeString();
        await change(ticket.contactId);
        const again = await deliver(body);
        expect([again.ticket.id, again.accessToken]).toEqual([ticket.id, null]);
      }
      // The same address, but whoever has the account is not whoever reads the mail.
      const body = { ...mail(), email: user.email };
      const { ticket } = await deliver(body);
      await merge(ticket.contactId, account.contactId);
      expect((await deliver(body)).accessToken).toBeNull();
      // Nor when the account is gone.
      await (await auth.$context).internalAdapter.deleteUser(user.id);
      expect((await get(account.contactId)).userId).toBeNull();
      expect((await deliver(body)).accessToken).toBeNull();
    });

    test("a mail that is being filed during the merge gets a contact of its own", async () => {
      let meanwhile = async () => {};
      await start({
        customers: { allowAnonymous: true },
        hooks: { beforeTicketCreate: () => meanwhile() },
      });
      const { ticket } = await visitor();
      const { email } = await get(ticket.contactId);
      const target = await visitor();
      meanwhile = async () => {
        meanwhile = async () => {};
        await merge(ticket.contactId, target.ticket.contactId);
      };
      const late = await auth.api.ingestHelpdeskTicket({
        body: { email, subject: "S", body: "B" },
      });
      expect(late.ticket.contactId).not.toBe(ticket.contactId);
      expect(await get(late.ticket.contactId)).toMatchObject({ email, mergedIntoId: null });
    });

    test("does not reach into another organization", async () => {
      const multi = await createAuth({ tenancy: "organization" });
      const [acme, globex] = [
        await createOrganization(multi, "acme"),
        await createOrganization(multi, "globex"),
      ];
      const contactIn = async ({ id, owner }: typeof acme) =>
        (
          await multi.api.createHelpdeskContact({
            body: { organizationId: id, email: "c@example.com" },
            headers: owner.headers,
          })
        ).contact.id;
      const [ours, theirs] = [await contactIn(acme), await contactIn(globex)];
      const { headers } = acme.owner;
      const organizationId = acme.id;
      const { api } = multi;
      for (const [sourceId, targetId] of [
        [ours, theirs],
        [theirs, ours],
      ] as const) {
        const body = { organizationId, sourceId, targetId };
        expect(await codeOf(api.mergeHelpdeskContacts({ body, headers }))).toBe(
          "CONTACT_NOT_FOUND",
        );
      }
      const target = { organizationId, contactId: theirs };
      for (const attempt of [
        () => api.updateHelpdeskContact({ body: { ...target, name: "X" }, headers }),
        () => api.deleteHelpdeskContact({ body: { ...target, mode: "erase" }, headers }),
        () => api.exportHelpdeskContact({ body: target, headers }),
      ]) {
        expect(await codeOf(attempt)).toBe("CONTACT_NOT_FOUND");
      }
    });

    test("mail to a moved ticket still arrives, once, from its new contact", async () => {
      const [source, target] = [await visitor(), await visitor()];
      const mail = {
        conversationId: source.conversationId,
        body: "By mail",
        idempotencyKey: "<mail-1@example.com>",
      };
      const first = await auth.api.ingestHelpdeskMessage({ body: mail });
      await merge(source.ticket.contactId, target.ticket.contactId);
      const again = await auth.api.ingestHelpdeskMessage({ body: mail });
      expect(again.message.id).toBe(first.message.id);
      const next = await auth.api.ingestHelpdeskMessage({
        body: { ...mail, idempotencyKey: "<mail-2@example.com>" },
      });
      expect(next.message.authorContactId).toBe(target.ticket.contactId);
    });

    test("a mail that arrives again after the merge files nothing", async () => {
      const mail = {
        email: "mail@example.com",
        subject: "S",
        body: "B",
        idempotencyKey: "<first@example.com>",
      };
      const { ticket } = await auth.api.ingestHelpdeskTicket({ body: mail });
      await merge(ticket.contactId, (await visitor()).ticket.contactId);
      const again = await auth.api.ingestHelpdeskTicket({ body: mail });
      expect(again.ticket.id).toBe(ticket.id);
      await auth.api.deleteHelpdeskContact({
        body: { contactId: again.ticket.contactId, mode: "anonymize" },
        headers: boss.headers,
      });
      const body = { ...mail, issueAccessToken: true };
      const { accessToken, ...afterwards } = await auth.api.ingestHelpdeskTicket({ body });
      expect([afterwards.ticket.id, accessToken]).toEqual([ticket.id, null]);
      const { items } = await auth.api.listHelpdeskContacts({
        query: { email: mail.email },
        headers: boss.headers,
      });
      expect(items).toEqual([]);
    });

    test("a visitor who comes back is a new contact, not the target", async () => {
      const [source, target] = [await visitor(), await visitor()];
      await merge(source.ticket.contactId, target.ticket.contactId);
      const { contactId } = (await visitor(source.email)).ticket;
      expect([source.ticket.contactId, target.ticket.contactId]).not.toContain(contactId);
    });
  });

  describe("delete", () => {
    test("does not take a contact with it that the hook was not asked about", async () => {
      const asked: string[][] = [];
      let meanwhile = async () => {};
      await start({
        hooks: {
          beforeContactDelete: async ({ mergedContacts }) => {
            asked.push(mergedContacts.map(({ id }) => id));
            await meanwhile();
          },
        },
      });
      for (const mode of ["anonymize", "erase"] as const) {
        const [held, free] = [await visitor(), await visitor()];
        meanwhile = async () => void (await merge(held.ticket.contactId, free.ticket.contactId));
        expect(await codeOf(remove(free.ticket.contactId, mode))).toBe("CONTACT_CONFLICT");
        expect((await get(held.ticket.contactId)).email).toBe(held.email);
        expect(await messages(held.conversationId)).toHaveLength(1);
        meanwhile = async () => {};
        await remove(free.ticket.contactId, mode);
        expect(asked.splice(0)).toEqual([[], [held.ticket.contactId]]);
      }
    });

    test("the error of a hook leaves no address behind", async () => {
      const address = "gone@example.com";
      const thrown: [unknown, string][] = [
        [Object.assign(new Error(`550 <${address}>`), { code: "EENVELOPE" }), "Error EENVELOPE"],
        [Object.assign(new TypeError(address), { code: `550 ${address}` }), "TypeError"],
        [Object.assign(new Error("x"), { name: address, code: 550 }), "550"],
        [Object.assign(new Error("x"), { code: { toString: () => address } }), "Error"],
        [{ name: "Jane", email: address }, "unknown"],
        [address, "unknown"],
        [null, "unknown"],
        [Object.defineProperty(new Error("x"), "name", { get: () => boom() }), "unknown"],
      ];
      const boom = () => {
        throw new Error(address);
      };
      let error: unknown;
      await start({ hooks: { afterContactDelete: () => Promise.reject(error) } });
      const { adapter } = await auth.$context;
      for (const [reason, stored] of thrown) {
        error = reason;
        await adapter.deleteMany({ model: "helpdeskOutbox", where: [] });
        await remove((await visitor()).ticket.contactId, "erase");
        const events = await adapter.findMany<{ lastError: string }>({ model: "helpdeskOutbox" });
        expect(events.map(({ lastError }) => lastError)).toEqual([stored]);
      }
    });

    test("has no default", async () => {
      const { ticket } = await visitor();
      const response = await http(auth, "POST", "/helpdesk/contact/delete", {
        headers: boss.headers,
        body: { contactId: ticket.contactId },
      });
      expect(response.status).toBe(400);
      expect((await get(ticket.contactId)).deletedAt).toBeNull();
    });

    test("anonymize keeps the ticket, its number and its messages, but not who it was", async () => {
      const [old, one] = [await visitor(), await visitor()];
      const { contactId } = one.ticket;
      await merge(old.ticket.contactId, contactId);
      await remove(contactId, "anonymize");
      for (const id of [contactId, old.ticket.contactId]) {
        expect(await get(id)).toMatchObject({ email: "", name: null, userId: null });
      }
      const database = auth.options.database as unknown as Database;
      const everything = JSON.stringify(database.query("SELECT * FROM helpdeskContact").all());
      for (const { email } of [old, one]) expect(everything).not.toContain(email);
      expect(
        await auth.api.getHelpdeskTicket({
          query: { ticketId: one.ticket.id },
          headers: boss.headers,
        }),
      ).toEqual(one.ticket);
      expect(await messages(one.conversationId)).toMatchObject([{ authorContactId: contactId }]);
      expect(await read(one)).toBe(401);
      expect((await visitor(one.email)).ticket.contactId).not.toBe(contactId);
      // No token can be made for somebody who is gone.
      const body = { ticketId: one.ticket.id };
      expect(await codeOf(auth.api.issueHelpdeskAccessToken({ body }))).toBe("CONTACT_NOT_FOUND");
      expect(await codeOf(remove(contactId, "anonymize"))).toBe("CONTACT_NOT_FOUND");
      expect(await codeOf(merge(contactId, (await visitor()).ticket.contactId))).toBe(
        "CONTACT_NOT_FOUND",
      );
      await remove(contactId, "erase");
      expect(await codeOf(get(contactId))).toBe("CONTACT_NOT_FOUND");
      expect(events.filter(({ type }) => type === "contact.deleted")).toHaveLength(2);
    });

    test("an account that was anonymized starts over", async () => {
      const user = await signUp(auth);
      const file = () =>
        auth.api.createHelpdeskCustomerTicket({
          body: { subject: "S", body: "B" },
          headers: user.headers,
        });
      const list = async () =>
        (await auth.api.listHelpdeskCustomerTickets({ query: {}, headers: user.headers })).items;
      const { ticket } = await file();
      const store = await repositoryOf(auth);
      const contactId = (await store.tickets.findById(SCOPE, ticket.id))?.contactId ?? "";
      await remove(contactId, "anonymize");
      expect(await codeOf(list())).toBe("CONTACT_NOT_FOUND");
      const second = await file();
      expect((await list()).map(({ id }) => id)).toEqual([second.ticket.id]);
    });

    test("erase never gives a number again", async () => {
      const one = await visitor();
      await remove(one.ticket.contactId, "erase");
      expect((await visitor()).ticket.number).toBe(Number(one.ticket.number) + 1);
      expect(await read(one)).toBe(401);
    });

    test("a before hook can refuse it", async () => {
      const { ticket } = await visitor();
      before = () => {
        throw new HelpdeskError("OPERATION_REJECTED", "Legal hold");
      };
      for (const mode of ["anonymize", "erase"] as const) {
        expect(await codeOf(remove(ticket.contactId, mode))).toBe("OPERATION_REJECTED");
      }
      expect((await get(ticket.contactId)).deletedAt).toBeNull();
    });
  });

  describe("export", () => {
    const exported = (
      contactId: string,
      options: { includeInternal?: boolean; limit?: number; cursor?: string } = {},
      headers = boss.headers,
    ) => auth.api.exportHelpdeskContact({ body: { contactId, ...options }, headers });

    test("has everything of the contact, no agent's id, and notes only on demand", async () => {
      const [old, one] = [await visitor(), await visitor()];
      const { contactId } = one.ticket;
      for (const visibility of ["public", "internal"] as const) {
        await auth.api.sendHelpdeskMessage({
          body: { conversationId: one.conversationId, body: `By agent, ${visibility}`, visibility },
          headers: boss.headers,
        });
      }
      await auth.api.assignHelpdeskTicket({
        body: { ticketId: one.ticket.id, assigneeId: boss.id },
        headers: boss.headers,
      });
      await merge(old.ticket.contactId, contactId);

      const plain = await exported(contactId);
      expect(plain.contact.email).toBe(one.email);
      expect(plain.mergedContacts.map(({ email }) => email)).toEqual([old.email]);
      const bodies = ({ tickets }: typeof plain) =>
        tickets.items.flatMap(({ conversations }) =>
          conversations.flatMap(({ messages }) => messages.map(({ body }) => body)),
        );
      expect(bodies(plain).sort()).toEqual(["By agent, public", "Hello", "Hello"]);
      const full = await exported(contactId, { includeInternal: true });
      expect(bodies(full)).toContain("By agent, internal");
      expect(JSON.stringify(full)).not.toContain(boss.id);
      expect(events.filter(({ type }) => type === "contact.exported")).toHaveLength(2);
    });

    test("comes in pages, and each one is recorded", async () => {
      const email = "pages@example.com";
      const filed = [await visitor(email), await visitor(email), await visitor(email)];
      const contactId = filed[0]?.ticket.contactId ?? "";
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const { tickets } = await exported(contactId, { limit: 2, ...(cursor && { cursor }) });
        seen.push(...tickets.items.map(({ id }) => id));
        cursor = tickets.nextCursor ?? undefined;
      } while (cursor);
      expect(seen.sort()).toEqual(filed.map(({ ticket }) => ticket.id).sort());
      expect(events).toHaveLength(2);
      // From the start of the list, but not without a cursor.
      await exported(contactId, { cursor: btoa(encodeURIComponent('["createdAt:asc","",0]')) });
      expect(events).toHaveLength(3);
    });
  });

  test("what cannot be undone is refused without transactions, and numbers still work", async () => {
    const store = await repositoryOf(auth);
    const plain = { ...store, capabilities: { transactions: false } };
    await start({ repository: { ...plain, transaction: (work) => work(plain) } });
    // A custom repository has no tables of its own in this instance. Use the first one's data.
    const headers = boss.headers;
    const { contact: a } = await auth.api.createHelpdeskContact({
      body: { email: "a@example.com" },
      headers,
    });
    const { contact: b } = await auth.api.createHelpdeskContact({
      body: { email: "b@example.com" },
      headers,
    });
    expect(await codeOf(merge(a.id, b.id))).toBe("TRANSACTIONS_REQUIRED");
    expect(await codeOf(remove(a.id, "anonymize"))).toBe("TRANSACTIONS_REQUIRED");
    expect(await codeOf(remove(a.id, "erase"))).toBe("TRANSACTIONS_REQUIRED");
    const { ticket } = await auth.api.createHelpdeskTicket({
      body: { contactId: a.id, subject: "S", body: "B" },
      headers,
    });
    expect(ticket.number).toBe(1);
  });

  test("a merge or deletion whose event cannot be stored did not happen", async () => {
    const [one, two] = [await visitor(), await visitor()];
    const database = auth.options.database as unknown as Database;
    const dump = () =>
      ["Contact", "Ticket", "Conversation", "Message", "AccessToken"].map((table) =>
        database.query(`SELECT * FROM helpdesk${table} ORDER BY id`).all(),
      );
    const stored = dump();
    database.run(
      "CREATE TRIGGER full BEFORE INSERT ON helpdeskOutbox BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );
    for (const attempt of [
      () => merge(one.ticket.contactId, two.ticket.contactId),
      () => remove(one.ticket.contactId, "anonymize"),
      () => remove(one.ticket.contactId, "erase"),
      () => update({ contactId: one.ticket.contactId, email: "x@example.com" }),
    ]) {
      await expect(attempt()).rejects.toThrow("disk full");
      expect(dump()).toEqual(stored);
    }
  });
});

test("a repository written for 0.0.2 is refused at the start", async () => {
  const store = await repositoryOf(await createAuth());
  const { counters: _, ...old } = store;
  expect(await codeOf(createAuth({ repository: old as typeof store }))).toContain("counters.next");
  const { erase: __, ...contacts } = store.contacts;
  expect(
    await codeOf(createAuth({ repository: { ...store, contacts } as typeof store })),
  ).toContain("contacts.erase");
});
