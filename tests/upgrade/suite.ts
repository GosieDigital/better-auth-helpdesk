import { expect } from "bun:test";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { createOrganization, http, signUp, type TestAuth } from "../harness.js";
import { multiTenant, singleTenant, type Version } from "./options.js";

/** Once per instance: an ORM adapter belongs to the first options it is given. */
export type Connect = () => BetterAuthOptions["database"];
/** 0.0.2 has no ticket numbers, and no contact versions. */
const NUMBERED = process.env.PUBLISHED_VERSION !== "0.0.2";
const MODELS = ["Contact", "Ticket", "Conversation", "Message", "AccessToken", "Outbox"].map(
  (name) => `helpdesk${name}`,
);
const open = (version: Version, connect: Connect) => ({
  auth: betterAuth(singleTenant(version, connect())) as unknown as TestAuth,
  organizations: betterAuth(multiTenant(version, connect())) as unknown as TestAuth,
});

/** Every helpdesk row, as the adapter of that version reads it. */
async function dump(auth: TestAuth) {
  const { adapter } = await auth.$context;
  const rows: Record<string, Record<string, unknown>[]> = {};
  for (const model of MODELS) {
    const found = await adapter.findMany<{ id: string }>({ model, limit: 1000 });
    rows[model] = found.sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
  }
  return JSON.parse(JSON.stringify(rows)) as typeof rows;
}

const cookieOf = (headers: Headers) => headers.get("cookie") ?? "";
export type Before = Awaited<ReturnType<typeof fill>>;

/** Uses the published version. Returns only JSON, because the ORMs need a second process. */
export async function fill(connect: Connect) {
  const { auth, organizations } = open("published", connect);
  const agent = await signUp(auth, "agent@example.com");
  const customer = await signUp(auth, "customer@example.com");
  const visit = async (email: string) =>
    (
      await http(auth, "POST", "/helpdesk/customer/ticket/create", {
        body: { email, subject: `By ${email}`, body: "B" },
      })
    ).json;
  const visits = [
    await visit("one@example.com"),
    await visit("two@example.com"),
    await visit("two@example.com"),
  ];
  const tickets: string[] = visits.map(({ ticket }) => String(ticket.id));
  const reply = {
    conversationId: String(visits[0].conversation.id),
    body: "Reply",
    idempotencyKey: "reply-key",
  };
  const replied = await http(auth, "POST", "/helpdesk/customer/message/send", {
    headers: new Headers({ "x-helpdesk-token": visits[0].accessToken }),
    body: reply,
  });
  const own = await auth.api.createHelpdeskCustomerTicket({
    body: { subject: "Own", body: "B" },
    headers: customer.headers,
  });
  tickets.push(String(own.ticket.id));
  const mail = {
    email: "one@example.com",
    subject: "Mail",
    body: "B",
    idempotencyKey: "<mail@example.com>",
  };
  const mailed = await auth.api.ingestHelpdeskTicket({ body: mail });
  tickets.push(String(mailed.ticket.id));
  const { items } = await auth.api.listHelpdeskContacts({
    query: { email: "one@example.com" },
    headers: agent.headers,
  });
  const byAgent = {
    contactId: String(items[0]?.id),
    subject: "By agent",
    body: "B",
    idempotencyKey: "agent-key",
  };
  const filed = await auth.api.createHelpdeskTicket({ body: byAgent, headers: agent.headers });
  tickets.push(String(filed.ticket.id));
  await auth.api.assignHelpdeskTicket({
    body: { ticketId: String(own.ticket.id), assigneeId: agent.id },
    headers: agent.headers,
  });
  await auth.api.sendHelpdeskMessage({
    body: { conversationId: String(own.conversation.id), body: "Note", visibility: "internal" },
    headers: agent.headers,
  });
  await auth.api.updateHelpdeskTicket({
    body: { ticketId: tickets[1] ?? "", status: "closed" },
    headers: agent.headers,
  });

  const org = await createOrganization(organizations, "acme");
  const inOrganization: string[] = [];
  for (const email of ["one@example.com", "org@example.com"]) {
    const { contact } = await organizations.api.createHelpdeskContact({
      body: { organizationId: org.id, email },
      headers: org.owner.headers,
    });
    const { ticket } = await organizations.api.createHelpdeskTicket({
      body: { organizationId: org.id, contactId: contact.id, subject: "Org", body: "B" },
      headers: org.owner.headers,
    });
    inOrganization.push(String(ticket.id));
  }
  return {
    rows: await dump(auth),
    tickets,
    inOrganization,
    byAgent,
    mail,
    organizationId: org.id,
    reply: { ...reply, messageId: String(replied.json.message.id) },
    accessToken: String(visits[0].accessToken),
    cookies: {
      agent: cookieOf(agent.headers),
      customer: cookieOf(customer.headers),
      owner: cookieOf(org.owner.headers),
    },
  };
}

/** Uses this version on the migrated database. */
export async function verify(connect: Connect, before: Before) {
  const { auth, organizations } = open("current", connect);
  const { api } = auth;
  const headers = new Headers({ cookie: before.cookies.agent });
  const get = (ticketId: string) => api.getHelpdeskTicket({ query: { ticketId }, headers });

  // No row was lost, and none of the old columns changed.
  const rows = await dump(auth);
  for (const model of MODELS) expect(rows[model]).toMatchObject(before.rows[model] ?? []);
  for (const model of MODELS) expect(rows[model]).toHaveLength(before.rows[model]?.length ?? -1);

  // Sessions, tokens and idempotency keys survive.
  const token = new Headers({ "x-helpdesk-token": before.accessToken });
  const [first = "", second = "", third = "", , mailed = "", byAgent = ""] = before.tickets;
  const path = `/helpdesk/customer/ticket/get?ticketId=${first}`;
  const opened = await http(auth, "GET", path, { headers: token });
  expect([opened.status, opened.json.number]).toEqual([200, NUMBERED ? 1 : null]);
  const { messageId, ...reply } = before.reply;
  const again = await http(auth, "POST", "/helpdesk/customer/message/send", {
    headers: token,
    body: reply,
  });
  expect(String(again.json.message.id)).toBe(messageId);
  const customer = new Headers({ cookie: before.cookies.customer });
  const repeated = await api.createHelpdeskTicket({ body: before.byAgent, headers });
  expect(String(repeated.ticket.id)).toBe(byAgent);
  const delivered = await api.ingestHelpdeskTicket({ body: before.mail });
  expect(String(delivered.ticket.id)).toBe(mailed);

  // The previous version still works on the new schema, for a rollback.
  const previous = open("published", connect).auth;
  const late = await previous.api.createHelpdeskCustomerTicket({
    body: { subject: "Late", body: "B" },
    headers: customer,
  });
  // A new sender too: 0.0.2 must be able to insert a contact without the new columns.
  const stranger = await previous.api.ingestHelpdeskTicket({
    body: { email: "stranger@example.com", subject: "New", body: "B" },
  });
  const filedByPrevious = [String(late.ticket.id), String(stranger.ticket.id)];
  const given: unknown[] = [];
  for (const id of filedByPrevious) given.push((await get(id)).number);
  expect(given).toEqual(NUMBERED ? [7, 8] : [null, null]);

  // Numbers: by age, for each scope from 1, and only once.
  const run = () => api.numberHelpdeskTickets({ body: { limit: 3 } });
  const progress = [];
  do progress.push(await run());
  while (!progress.at(-1)?.done);
  expect(progress.map(({ numbered }) => numbered)).toEqual(NUMBERED ? [0] : [3, 3, 3, 1]);
  const numbers = [];
  for (const id of [...before.tickets, ...filedByPrevious]) numbers.push((await get(id)).number);
  expect(numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  const { organizationId } = before;
  const owner = new Headers({ cookie: before.cookies.owner });
  const inOrganization = [];
  for (const ticketId of before.inOrganization) {
    const query = { organizationId, ticketId };
    const { number } = await organizations.api.getHelpdeskTicket({ query, headers: owner });
    inOrganization.push(number);
  }
  expect(inOrganization).toEqual([1, 2]);
  expect(await run()).toEqual({ numbered: 0, done: true });
  const next = await api.createHelpdeskCustomerTicket({
    body: { subject: "Next", body: "B" },
    headers: customer,
  });
  expect(next.ticket.number).toBe(9);

  // Contacts of 0.0.2 can be changed, merged and deleted.
  const [one, two] = [(await get(first)).contactId, (await get(second)).contactId];
  const updated = await api.updateHelpdeskContact({
    body: { contactId: one, name: "Known", expectedVersion: 0 },
    headers,
  });
  expect(updated).toMatchObject({ name: "Known", version: 1 });
  await api.mergeHelpdeskContacts({ body: { sourceId: two, targetId: one }, headers });
  for (const ticketId of [second, third]) expect((await get(ticketId)).contactId).toBe(one);
  const exported = await api.exportHelpdeskContact({ body: { contactId: one }, headers });
  expect(exported.tickets.items.map(({ id }) => String(id)).sort()).toEqual(
    [first, second, third, mailed, byAgent].sort(),
  );
  await api.deleteHelpdeskContact({ body: { contactId: one, mode: "anonymize" }, headers });
  await api.deleteHelpdeskContact({ body: { contactId: one, mode: "erase" }, headers });
  const left = await dump(auth);
  expect(left.helpdeskTicket).toHaveLength(
    before.tickets.length + before.inOrganization.length - 2,
  );
}

/**
 * A database that this version created with Better Auth's own migration. This version works on it.
 * So does 0.0.3. 0.0.2 cannot add contacts until `version` has a default, as docs/UPGRADING.md says.
 */
export async function verifyFresh(connect: Connect, setDefault?: () => Promise<unknown>) {
  const { api } = open("current", connect).auth;
  const { headers } = await signUp(open("current", connect).auth);
  const mail = (email: string) => ({ email, subject: "S", body: "B" });
  const { ticket } = await api.ingestHelpdeskTicket({ body: mail("one@example.com") });
  const { contactId } = ticket;
  const contact = await api.getHelpdeskContact({ query: { contactId }, headers });
  expect(contact.version).toBe(0);
  const updated = await api.updateHelpdeskContact({
    body: { contactId, name: "Known", expectedVersion: 0 },
    headers,
  });
  expect(updated.version).toBe(1);
  const other = await api.ingestHelpdeskTicket({ body: mail("two@example.com") });
  const body = { sourceId: contactId, targetId: other.ticket.contactId };
  expect((await api.mergeHelpdeskContacts({ body, headers })).version).toBe(0);

  const file = (email: string) =>
    open("published", connect).auth.api.ingestHelpdeskTicket({ body: mail(email) });
  if (NUMBERED) return expect((await file("three@example.com")).ticket.number).toBe(3);
  await expect(file("three@example.com")).rejects.toThrow(/version/);
  if (!setDefault) return;
  await setDefault();
  const filed = await file("three@example.com");
  const { version } = await api.getHelpdeskContact({
    query: { contactId: String(filed.ticket.contactId) },
    headers,
  });
  expect(version).toBe(0);
}
