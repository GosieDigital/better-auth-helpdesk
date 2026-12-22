import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { betterAuth } from "better-auth";
import { helpdesk } from "../src/index.js";
import { codeOf, createAuth, createOrganization, http, signUp, type TestAuth } from "./harness.js";

type Org = Awaited<ReturnType<typeof createOrganization>>;

describe("organization mode", () => {
  let auth: TestAuth;
  let acme: Org;
  let globex: Org;

  beforeAll(async () => {
    auth = await createAuth({
      tenancy: "organization",
      agents: { roleMapping: { owner: "admin", member: "agent" } },
    });
    acme = await createOrganization(auth, "acme");
    globex = await createOrganization(auth, "globex");
  });

  const ticketIn = async (org: Org) => {
    const { headers } = org.owner;
    const { contact } = await auth.api.createHelpdeskContact({
      body: { organizationId: org.id, email: "customer@example.com" },
      headers,
    });
    const created = await auth.api.createHelpdeskTicket({
      body: { organizationId: org.id, contactId: contact.id, subject: "Help", body: "Hello" },
      headers,
    });
    return { ...created, contact };
  };

  test("fails to start without the organization plugin", async () => {
    const broken = betterAuth({
      secret: "test-secret-that-is-long-enough-for-better-auth",
      baseURL: "http://localhost:3000",
      database: new Database(":memory:"),
      logger: { disabled: true },
      plugins: [helpdesk({ tenancy: "organization" })],
    });
    await expect(broken.$context).rejects.toThrow(/organization\(\) plugin/);
  });

  test("adds no organization, member or team tables of its own", () => {
    const { schema } = helpdesk({ tenancy: "organization" });
    expect(Object.keys(schema).every((table) => table.startsWith("helpdesk"))).toBe(true);
  });

  test("uses the active organization when none is given", async () => {
    const { ticket } = await ticketIn(acme);
    const { headers } = acme.owner;
    await auth.api.setActiveOrganization({ body: { organizationId: acme.id }, headers });
    const { items } = await auth.api.listHelpdeskTickets({ query: {}, headers });
    expect(items.map((item) => item.id)).toContain(ticket.id);

    const stranger = await signUp(auth);
    expect(
      await codeOf(auth.api.listHelpdeskTickets({ query: {}, headers: stranger.headers })),
    ).toBe("ORGANIZATION_REQUIRED");
  });

  test("a member's access follows the current role mapping and membership", async () => {
    const member = await acme.join("member");
    const admin = await acme.join("admin");
    const me = (headers: Headers) =>
      auth.api.getHelpdeskAgent({ query: { organizationId: acme.id }, headers });
    expect((await me(member.headers)).permissions).not.toContain("helpdesk:admin");
    // `admin` is not in this mapping, so it grants nothing.
    expect(await codeOf(me(admin.headers))).toBe("HELPDESK_FORBIDDEN");

    await auth.api.removeMember({
      body: { memberIdOrEmail: member.email, organizationId: acme.id },
      headers: acme.owner.headers,
    });
    expect(await codeOf(me(member.headers))).toBe("HELPDESK_FORBIDDEN");
  });

  test("by default an ordinary member has no access", async () => {
    const strict = await createAuth({ tenancy: "organization" });
    const org = await createOrganization(strict, "strict");
    const member = await org.join("member");
    const query = { organizationId: org.id };
    expect(await codeOf(strict.api.getHelpdeskAgent({ query, headers: member.headers }))).toBe(
      "HELPDESK_FORBIDDEN",
    );
    const owner = await strict.api.getHelpdeskAgent({ query, headers: org.owner.headers });
    expect(owner.permissions).toContain("helpdesk:admin");
  });

  test("naming another organization grants nothing, whether or not it exists", async () => {
    await ticketIn(globex);
    const { headers } = acme.owner;
    const answers = [];
    for (const organizationId of [globex.id, "does-not-exist"]) {
      const response = await http(
        auth,
        "GET",
        `/helpdesk/ticket/list?organizationId=${organizationId}`,
        { headers },
      );
      answers.push([response.status, response.text]);
    }
    expect(answers[0]?.[0]).toBe(403);
    expect(answers[0]).toEqual(answers[1]);
  });

  test("another tenant's records do not exist, for every agent operation", async () => {
    const theirs = await ticketIn(globex);
    const { headers } = acme.owner;
    const organizationId = acme.id;
    const ticketId = theirs.ticket.id;
    const conversationId = theirs.conversation.id;
    const contactId = theirs.contact.id;
    const { api } = auth;

    const attempts: [() => Promise<unknown>, string][] = [
      [
        () => api.getHelpdeskTicket({ query: { organizationId, ticketId }, headers }),
        "TICKET_NOT_FOUND",
      ],
      [
        () =>
          api.updateHelpdeskTicket({
            body: { organizationId, ticketId, status: "closed" },
            headers,
          }),
        "TICKET_NOT_FOUND",
      ],
      [
        () =>
          api.assignHelpdeskTicket({
            body: { organizationId, ticketId, assigneeId: acme.owner.id },
            headers,
          }),
        "TICKET_NOT_FOUND",
      ],
      [
        () => api.listHelpdeskConversations({ query: { organizationId, ticketId }, headers }),
        "TICKET_NOT_FOUND",
      ],
      [
        () =>
          api.createHelpdeskConversation({
            body: { organizationId, ticketId, channel: "api" },
            headers,
          }),
        "TICKET_NOT_FOUND",
      ],
      [
        () => api.listHelpdeskMessages({ query: { organizationId, conversationId }, headers }),
        "CONVERSATION_NOT_FOUND",
      ],
      [
        () =>
          api.sendHelpdeskMessage({ body: { organizationId, conversationId, body: "x" }, headers }),
        "CONVERSATION_NOT_FOUND",
      ],
      [
        () => api.getHelpdeskContact({ query: { organizationId, contactId }, headers }),
        "CONTACT_NOT_FOUND",
      ],
      [
        () =>
          api.createHelpdeskTicket({
            body: { organizationId, contactId, subject: "S", body: "B" },
            headers,
          }),
        "CONTACT_NOT_FOUND",
      ],
    ];
    for (const [attempt, code] of attempts) expect(await codeOf(attempt)).toBe(code);

    const untouched = await api.getHelpdeskTicket({
      query: { organizationId: globex.id, ticketId },
      headers: globex.owner.headers,
    });
    expect(untouched).toEqual(theirs.ticket);
  });

  test("the same customer is a separate contact in each organization", async () => {
    const [a, b] = [await ticketIn(acme), await ticketIn(globex)];
    expect(a.contact.email).toBe(b.contact.email);
    expect(a.contact.id).not.toBe(b.contact.id);
  });

  test("assigns to agents and teams of the same organization only", async () => {
    const { ticket } = await ticketIn(acme);
    const { headers } = acme.owner;
    const colleague = await acme.join("member");
    const teamOf = async (org: Org) =>
      auth.api.createTeam({
        body: { name: "Support", organizationId: org.id },
        headers: org.owner.headers,
      });
    const ours = await teamOf(acme);
    const theirs = await teamOf(globex);
    const assign = (body: { assigneeId?: string; teamId?: string }) =>
      auth.api.assignHelpdeskTicket({
        body: { organizationId: acme.id, ticketId: ticket.id, ...body },
        headers,
      });
    expect((await assign({ assigneeId: colleague.id })).assigneeId).toBe(colleague.id);
    expect((await assign({ teamId: ours.id })).teamId).toBe(ours.id);
    expect(await codeOf(assign({ assigneeId: globex.owner.id }))).toBe("INVALID_ASSIGNEE");
    expect(await codeOf(assign({ teamId: theirs.id }))).toBe("INVALID_TEAM");
  });

  test("resolveRoles cannot let a non-member in", async () => {
    const generous = await createAuth({
      tenancy: "organization",
      agents: { resolveRoles: () => "admin" },
    });
    const org = await createOrganization(generous, "generous");
    const stranger = await signUp(generous);
    const query = { organizationId: org.id };
    expect(await codeOf(generous.api.getHelpdeskAgent({ query, headers: stranger.headers }))).toBe(
      "HELPDESK_FORBIDDEN",
    );

    // Nor make one assignable.
    const { headers } = org.owner;
    const { contact } = await generous.api.createHelpdeskContact({
      body: { ...query, email: "c@example.com" },
      headers,
    });
    const { ticket } = await generous.api.createHelpdeskTicket({
      body: { ...query, contactId: contact.id, subject: "S", body: "B" },
      headers,
    });
    const body = { ...query, ticketId: ticket.id, assigneeId: stranger.id };
    expect(await codeOf(generous.api.assignHelpdeskTicket({ body, headers }))).toBe(
      "INVALID_ASSIGNEE",
    );
  });

  test("purging a deleted organization leaves the others alone", async () => {
    const doomed = await createOrganization(auth, "doomed");
    await ticketIn(doomed);
    const kept = await ticketIn(acme);
    await auth.api.purgeHelpdeskOrganization({ body: { organizationId: doomed.id } });
    const query = { organizationId: doomed.id };
    const { headers } = doomed.owner;
    expect((await auth.api.listHelpdeskTickets({ query, headers })).items).toEqual([]);
    expect((await auth.api.listHelpdeskContacts({ query, headers })).items).toEqual([]);
    const still = await auth.api.getHelpdeskTicket({
      query: { organizationId: acme.id, ticketId: kept.ticket.id },
      headers: acme.owner.headers,
    });
    expect(still.id).toBe(kept.ticket.id);
  });
});
