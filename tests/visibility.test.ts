import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { canSeeTicket, grantedViews, withinView } from "../src/core/visibility.js";
import {
  HELPDESK_PERMISSIONS,
  type HelpdeskActor,
  type HelpdeskHooks,
  type HelpdeskPermission,
  type Ticket,
  type TicketView,
} from "../src/index.js";
import {
  adapterOf,
  codeOf,
  createAuth,
  createOrganization,
  http,
  signUp,
  type TestUser,
} from "./harness.js";

const READS = [
  "ticket:read",
  "ticket:read-assigned",
  "ticket:read-team",
  "ticket:read-unassigned",
] as const;

describe("the rule", () => {
  const agent = (permissions: readonly HelpdeskPermission[]) =>
    ({
      type: "agent",
      userId: "me",
      permissions: new Set(permissions),
      teamIds: new Set(["mine"]),
    }) as const satisfies HelpdeskActor;
  const tickets = ["me", "other", null].flatMap((assigneeId) =>
    ["mine", "theirs", null].map((teamId) => ({ assigneeId, teamId }) as Ticket),
  );
  const combinations = Array.from({ length: 2 ** READS.length }, (_, mask) =>
    READS.filter((_, bit) => mask & (1 << bit)),
  );

  test("grants what the permissions say, for every ticket", () => {
    for (const permissions of combinations) {
      for (const ticket of tickets) {
        const { assigneeId, teamId } = ticket;
        const reasons = {
          "ticket:read": true,
          "ticket:read-assigned": assigneeId === "me",
          "ticket:read-team": teamId === "mine",
          "ticket:read-unassigned": assigneeId === null && teamId === null,
        };
        expect([permissions, ticket, canSeeTicket(agent(permissions), ticket)]).toEqual([
          permissions,
          ticket,
          permissions.some((permission) => reasons[permission]),
        ]);
      }
    }
  });

  test("the views an agent may list contain exactly the tickets they may open", () => {
    const contains = (view: TicketView, actor: ReturnType<typeof agent>, ticket: Ticket) => {
      const { within } = withinView(actor, view);
      if (!within) return true;
      if ("teamIds" in within) return within.teamIds.includes(ticket.teamId ?? "");
      if ("unassigned" in within) return ticket.assigneeId === null && ticket.teamId === null;
      return ticket.assigneeId === within.assigneeId;
    };
    for (const permissions of combinations) {
      const actor = agent(permissions);
      for (const ticket of tickets) {
        const listed = grantedViews(actor).some((view) => contains(view, actor, ticket));
        expect([permissions, ticket, listed]).toEqual([
          permissions,
          ticket,
          canSeeTicket(actor, ticket),
        ]);
      }
    }
  });
});

type Kind = "mine" | "team" | "free" | "hidden";

/** An organization with a restricted agent, and one ticket of each kind. */
async function setup(hooks: HelpdeskHooks = {}) {
  const auth = await createAuth({
    tenancy: "organization",
    agents: { roleMapping: { owner: "admin", admin: "agent", member: "restricted" } },
    customers: { allowAnonymous: true, canSubmit: () => true },
    hooks,
  });
  const { api } = auth;
  const org = await createOrganization(auth, "acme");
  const { headers: boss } = org.owner;
  const organizationId = org.id;
  const rita = await org.join("member");
  const colleague = await org.join("admin");
  const newTeam = async (name: string, inOrg = org) =>
    String(
      (
        await api.createTeam({
          body: { name, organizationId: inOrg.id },
          headers: inOrg.owner.headers,
        })
      ).id,
    );
  const join = async (teamId: string, user: TestUser, inOrg = org) => {
    await api.addTeamMember({
      body: { teamId, userId: user.id, organizationId: inOrg.id },
      headers: inOrg.owner.headers,
    });
  };
  const [red, blue] = [await newTeam("red"), await newTeam("blue")];
  await join(red, rita);
  await join(blue, colleague);

  const file = async (assignment: { assigneeId?: string; teamId?: string } = {}) => {
    const { contact } = await api.createHelpdeskContact({
      body: { organizationId, email: `${crypto.randomUUID()}@example.com` },
      headers: boss,
    });
    const created = await api.createHelpdeskTicket({
      body: { organizationId, contactId: contact.id, subject: "SUBJECT", body: "BODY" },
      headers: boss,
    });
    if (assignment.assigneeId || assignment.teamId) await assign(created.ticket.id, assignment);
    return {
      ticketId: created.ticket.id,
      number: Number(created.ticket.number),
      conversationId: created.conversation.id,
      contactId: contact.id,
    };
  };
  const assign = (
    ticketId: string,
    assignment: { assigneeId?: string | null; teamId?: string | null },
  ) =>
    api.assignHelpdeskTicket({ body: { organizationId, ticketId, ...assignment }, headers: boss });
  const tickets: Record<Kind, Awaited<ReturnType<typeof file>>> = {
    mine: await file({ assigneeId: rita.id }),
    team: await file({ teamId: red }),
    free: await file(),
    hidden: await file({ assigneeId: colleague.id, teamId: blue }),
  };
  const database = auth.options.database as unknown as Database;
  const stored = () =>
    ["Ticket", "Conversation", "Message", "Contact", "AccessToken", "Outbox", "Counter"].map(
      (table) => database.query(`SELECT * FROM helpdesk${table} ORDER BY id`).all(),
    );
  const list = async (query: object, headers = rita.headers) =>
    (await api.listHelpdeskTickets({ query: { organizationId, ...query }, headers })).items.map(
      ({ id }) => id,
    );
  return {
    ...{ auth, api, org, organizationId, boss, rita, colleague, red, blue, tickets },
    ...{ file, assign, stored, list, newTeam, join },
  };
}

describe("a restricted agent", () => {
  type Target = Awaited<ReturnType<typeof setup>>["tickets"]["mine"];
  type Case = (target: Target) => ["GET" | "POST", object];
  /** What a request names is a ticket or contact. For the others there is nothing to guess. */
  const NOTHING_TO_GUESS = [
    "getHelpdeskAgent",
    "listHelpdeskDeadEvents",
    "retryHelpdeskEvent",
    "createHelpdeskCustomerTicket",
    "listHelpdeskCustomerTickets",
  ];
  const text = { subject: "S", body: "B" };
  /** Allowed for what the agent can see. */
  const VISIBLE: Record<string, Case[]> = {
    getHelpdeskTicket: [({ ticketId }) => ["GET", { ticketId }]],
    getHelpdeskTicketByNumber: [({ number }) => ["GET", { number }]],
    listHelpdeskTickets: [
      ({ contactId }) => ["GET", { contactId }],
      ({ contactId }) => ["GET", { contactId, view: "team" }],
    ],
    createHelpdeskTicket: [({ contactId }) => ["POST", { contactId, ...text }]],
    updateHelpdeskTicket: [({ ticketId }) => ["POST", { ticketId, subject: "Mine now" }]],
    assignHelpdeskTicket: [({ ticketId }) => ["POST", { ticketId, assigneeId: null }]],
    createHelpdeskConversation: [({ ticketId }) => ["POST", { ticketId, channel: "phone" }]],
    listHelpdeskConversations: [({ ticketId }) => ["GET", { ticketId }]],
    sendHelpdeskMessage: [
      ({ conversationId }) => ["POST", { conversationId, body: "Hi" }],
      ({ conversationId }) => ["POST", { conversationId, body: "Hi", visibility: "internal" }],
    ],
    listHelpdeskMessages: [({ conversationId }) => ["GET", { conversationId }]],
    getHelpdeskContact: [({ contactId }) => ["GET", { contactId }]],
  };
  /** Refused, whatever it is about. */
  const REFUSED: Record<string, Case[]> = {
    createHelpdeskContact: [() => ["POST", { email: "c@example.com" }]],
    listHelpdeskContacts: [() => ["GET", {}]],
    updateHelpdeskContact: [({ contactId }) => ["POST", { contactId, name: "N" }]],
    mergeHelpdeskContacts: [
      ({ contactId }) => ["POST", { sourceId: contactId, targetId: contactId }],
    ],
    deleteHelpdeskContact: [
      ({ contactId }) => ["POST", { contactId, mode: "erase" }],
      ({ contactId }) => ["POST", { contactId, mode: "anonymize" }],
    ],
    exportHelpdeskContact: [({ contactId }) => ["POST", { contactId }]],
  };
  /** For customers. Working on a ticket does not make an agent its customer. */
  const CUSTOMER: Record<string, Case[]> = {
    getHelpdeskCustomerTicket: [({ ticketId }) => ["GET", { ticketId }]],
    listHelpdeskCustomerConversations: [({ ticketId }) => ["GET", { ticketId }]],
    sendHelpdeskCustomerMessage: [({ conversationId }) => ["POST", { conversationId, body: "Hi" }]],
    listHelpdeskCustomerMessages: [({ conversationId }) => ["GET", { conversationId }]],
  };

  const world = async () => {
    const context = await setup();
    const { auth, organizationId, rita } = context;
    const missing: Target = {
      ticketId: "x".repeat(32),
      number: 999_999,
      conversationId: "x".repeat(32),
      contactId: "x".repeat(32),
    };
    const call = (name: string, one: Case, target: Target, headers = rita.headers) => {
      const { path } = auth.api[name as keyof typeof auth.api] as unknown as { path: string };
      const [method, input] = one(target);
      const values = { organizationId, ...input };
      return method === "POST"
        ? http(auth, method, path, { headers, body: values })
        : http(auth, method, `${path}?${new URLSearchParams(values as Record<string, string>)}`, {
            headers,
          });
    };
    return { ...context, missing, call };
  };

  test("is considered by a test for every endpoint there is", async () => {
    const { api } = await world();
    const names = Object.entries(api)
      .filter(([, endpoint]) => (endpoint as { path?: string }).path?.startsWith("/helpdesk/"))
      .map(([name]) => name);
    const considered = [VISIBLE, REFUSED, CUSTOMER].flatMap(Object.keys).concat(NOTHING_TO_GUESS);
    expect(names.sort()).toEqual(considered.sort());
  });

  test("gets the same answer for what is hidden and for what does not exist", async () => {
    const { tickets, missing, call, stored, auth, rita, organizationId } = await world();
    // Or the customer endpoints would refuse before they look at the ticket.
    await auth.api.createHelpdeskCustomerTicket({
      body: { organizationId, ...text },
      headers: rita.headers,
    });
    const before = stored();
    for (const [name, cases] of Object.entries({ ...VISIBLE, ...REFUSED, ...CUSTOMER })) {
      for (const one of cases) {
        const hidden = await call(name, one, tickets.hidden);
        const absent = await call(name, one, missing);
        expect([name, hidden.status, hidden.text]).toEqual([name, absent.status, absent.text]);
        const empty = hidden.status === 200 && hidden.text === '{"items":[],"nextCursor":null}';
        expect([name, empty || [403, 404].includes(hidden.status)]).toEqual([name, true]);
        if (name in REFUSED) expect([name, hidden.json.code]).toEqual([name, "HELPDESK_FORBIDDEN"]);
        // Nor for a ticket of nobody, which needs a permission of its own.
        const free = await call(name, one, tickets.free);
        expect([name, free.text]).toEqual([name, absent.text]);
      }
    }
    expect(stored()).toEqual(before);
  });

  test("can do all of it with what they can see, or the test above would prove nothing", async () => {
    const { call, file, rita, red } = await world();
    for (const [kind, assignment] of [
      ["mine", { assigneeId: rita.id }],
      ["team", { teamId: red }],
    ] as const) {
      for (const [name, cases] of Object.entries(VISIBLE)) {
        for (const one of cases) {
          const { status, text } = await call(name, one, await file(assignment));
          expect([name, kind, status, text]).toEqual([name, kind, 200, text]);
        }
      }
    }
  });

  test("may be allowed to see what belongs to nobody", async () => {
    const auth = await createAuth({
      agents: { resolveRoles: ({ user }) => user.email.split(".")[0] ?? null },
      roles: { dispatcher: ["ticket:read-unassigned", "ticket:create", "contact:read-visible"] },
    });
    const boss = await signUp(auth, "admin.a@example.com");
    const { headers } = await signUp(auth, "dispatcher.b@example.com");
    const { contact } = await auth.api.createHelpdeskContact({
      body: { email: "c@example.com" },
      headers: boss.headers,
    });
    const body = { contactId: contact.id, subject: "S", body: "B" };
    expect(await codeOf(auth.api.createHelpdeskTicket({ body, headers }))).toBe(
      "CONTACT_NOT_FOUND",
    );
    const { ticket } = await auth.api.createHelpdeskTicket({ body, headers: boss.headers });
    const query = { ticketId: ticket.id };
    expect((await auth.api.getHelpdeskTicket({ query, headers })).id).toBe(ticket.id);
    // Not their own from the start: they could not see it any more.
    const mine = await auth.api.createHelpdeskTicket({ body, headers });
    expect(mine.ticket.assigneeId).toBeNull();
    await auth.api.assignHelpdeskTicket({
      body: { ...query, assigneeId: boss.id },
      headers: boss.headers,
    });
    expect(await codeOf(auth.api.getHelpdeskTicket({ query, headers }))).toBe("TICKET_NOT_FOUND");
  });

  test("reads one view at a time, which no filter and no cursor widens", async () => {
    const { list, tickets, colleague, red, blue, api, organizationId, rita, file } = await setup();
    const { mine, team, hidden } = tickets;
    expect(await list({})).toEqual([mine.ticketId]);
    expect(await list({ view: "assigned" })).toEqual([mine.ticketId]);
    expect(await list({ view: "team" })).toEqual([team.ticketId]);
    expect(await codeOf(list({ view: "all" }))).toBe("HELPDESK_FORBIDDEN");
    expect(await codeOf(list({ view: "unassigned" }))).toBe("HELPDESK_FORBIDDEN");
    expect(await list({ view: "team", teamId: blue })).toEqual([]);
    expect(await list({ view: "assigned", assigneeId: colleague.id })).toEqual([]);
    expect(await list({ view: "assigned", teamId: red })).toEqual([]);
    expect(await list({ view: "assigned", unassigned: true })).toEqual([]);
    expect(await list({ contactId: hidden.contactId })).toEqual([]);

    // A made-up cursor right before the hidden ticket, and one from another view.
    const { createdAt } = await api.getHelpdeskTicket({
      query: { organizationId, ticketId: hidden.ticketId },
      headers: colleague.headers,
    });
    const visible = [mine.ticketId, team.ticketId];
    for (const id of ["", hidden.ticketId]) {
      for (const at of [createdAt.getTime() - 1, createdAt.getTime(), createdAt.getTime() + 1]) {
        const cursor = btoa(encodeURIComponent(JSON.stringify(["createdAt:asc", id, at])));
        for (const view of ["assigned", "team"]) {
          const ids = await list({ view, sortBy: "createdAt", order: "asc", cursor });
          for (const found of ids) expect(visible).toContain(found);
        }
      }
    }
    await file({ teamId: red });
    const first = await api.listHelpdeskTickets({
      query: { organizationId, view: "team", limit: 1 },
      headers: rita.headers,
    });
    const elsewhere = await list({ view: "assigned", cursor: first.nextCursor ?? "none" });
    expect(elsewhere.every((id) => id === mine.ticketId)).toBe(true);
  });

  test("is not told by the contact that something hidden was filed for it", async () => {
    const { api, organizationId, boss, rita, tickets } = await setup();
    const { contactId } = tickets.mine;
    const contact = () =>
      api.getHelpdeskContact({ query: { organizationId, contactId }, headers: rita.headers });
    const before = await contact();
    const { ticket } = await api.createHelpdeskTicket({
      body: { organizationId, contactId, subject: "S", body: "B" },
      headers: boss,
    });
    await api.issueHelpdeskAccessToken({ body: { organizationId, ticketId: ticket.id } });
    expect(await contact()).toEqual(before);
  });

  test("owns a ticket they file, and only for a contact they can see", async () => {
    const { api, organizationId, rita, tickets } = await setup();
    const body = { organizationId, contactId: tickets.team.contactId, ...text };
    const { ticket } = await api.createHelpdeskTicket({ body, headers: rita.headers });
    expect(ticket).toMatchObject({ assigneeId: rita.id, teamId: null });
  });

  test("must not file what they could not see", async () => {
    const auth = await createAuth({
      agents: { resolveRoles: () => "filer" },
      roles: { filer: ["ticket:create", "ticket:read-team", "contact:read", "contact:create"] },
    });
    const { headers } = await signUp(auth);
    const { contact } = await auth.api.createHelpdeskContact({
      body: { email: "c@example.com" },
      headers,
    });
    const body = { contactId: contact.id, ...text };
    expect(await codeOf(auth.api.createHelpdeskTicket({ body, headers }))).toBe(
      "HELPDESK_FORBIDDEN",
    );
  });

  test("loses a ticket with the team, the assignment or the membership, at once", async () => {
    const { api, organizationId, boss, rita, red, tickets, assign, auth } = await setup();
    const open = (ticketId: string) =>
      codeOf(
        api
          .getHelpdeskTicket({ query: { organizationId, ticketId }, headers: rita.headers })
          .then(() => Promise.reject({ body: { code: "visible" } })),
      );
    expect(await open(tickets.team.ticketId)).toBe("visible");
    await api.removeTeamMember({
      body: { teamId: red, userId: rita.id, organizationId },
      headers: boss,
    });
    expect(await open(tickets.team.ticketId)).toBe("TICKET_NOT_FOUND");
    expect(await open(tickets.mine.ticketId)).toBe("visible");
    await assign(tickets.mine.ticketId, { assigneeId: null });
    expect(await open(tickets.mine.ticketId)).toBe("TICKET_NOT_FOUND");
    await assign(tickets.mine.ticketId, { assigneeId: rita.id });
    await auth.api.removeMember({
      body: { memberIdOrEmail: rita.email, organizationId },
      headers: boss,
    });
    expect(await open(tickets.mine.ticketId)).toBe("HELPDESK_FORBIDDEN");
  });

  test("gets nothing from a repeated key once the ticket belongs to somebody else", async () => {
    const { api, organizationId, rita, colleague, tickets, assign } = await setup();
    const { headers } = rita;
    const file = () =>
      api.createHelpdeskTicket({
        body: {
          organizationId,
          contactId: tickets.mine.contactId,
          ...text,
          idempotencyKey: "same-key",
        },
        headers,
      });
    const { ticket, conversation } = await file();
    const send = () =>
      api.sendHelpdeskMessage({
        body: {
          organizationId,
          conversationId: conversation.id,
          body: "Hi",
          idempotencyKey: "same-key",
        },
        headers,
      });
    const { message } = await send();
    expect((await file()).ticket.id).toBe(ticket.id);
    expect((await send()).message.id).toBe(message.id);
    await assign(ticket.id, { assigneeId: colleague.id });
    expect(await codeOf(file())).toBe("TICKET_NOT_FOUND");
    expect(await codeOf(send())).toBe("CONVERSATION_NOT_FOUND");
  });

  for (const visibility of ["public", "internal"] as const) {
    test(`writes no ${visibility} message to a ticket that is reassigned at that moment`, async () => {
      let between = async () => {};
      const context = await setup({ beforeMessageSend: () => between() });
      const { api, organizationId, rita, colleague, red, tickets, assign, boss } = context;
      const { conversationId, ticketId } = tickets.mine;
      const send = (idempotencyKey?: string) =>
        api.sendHelpdeskMessage({
          body: {
            organizationId,
            conversationId,
            body: "LATE",
            visibility,
            ...(idempotencyKey && { idempotencyKey }),
          },
          headers: rita.headers,
        });
      const count = async () =>
        (
          await api.listHelpdeskMessages({
            query: { organizationId, conversationId },
            headers: boss,
          })
        ).items.length;
      between = async () => void (await assign(ticketId, { assigneeId: colleague.id }));
      expect(await codeOf(send())).toBe("CONVERSATION_NOT_FOUND");
      expect(await count()).toBe(1);

      // Moved to where they can still see it: nothing is wrong.
      await assign(ticketId, { assigneeId: rita.id });
      between = async () => void (await assign(ticketId, { assigneeId: null, teamId: red }));
      expect((await send()).ticket).toMatchObject({ assigneeId: null, teamId: red });
      expect(await count()).toBe(2);

      // Two requests with one key. The other one was stored before the reassignment.
      between = async () => {
        between = async () => {};
        await send("same-key");
        await assign(ticketId, { assigneeId: colleague.id, teamId: null });
      };
      expect(await codeOf(send("same-key"))).toBe("CONVERSATION_NOT_FOUND");
      expect(await count()).toBe(3);
    });
  }

  test("writes nothing to a ticket that another team gets at that moment", async () => {
    let between = async () => {};
    /** Once: the change itself runs the hooks too. */
    const meanwhile = () => {
      const run = between;
      between = async () => {};
      return run();
    };
    const context = await setup({ beforeMessageSend: meanwhile, beforeTicketUpdate: meanwhile });
    const { auth, api, organizationId, rita, boss, blue, file, assign, red } = context;
    const { headers } = rita;
    // Opening a conversation has no hook. This is after it has read the ticket, and before it writes.
    const adapter = await adapterOf(auth);
    const transaction = adapter.transaction.bind(adapter);
    const beforeTransaction = () => {
      adapter.transaction = async (work) => {
        adapter.transaction = transaction;
        await meanwhile();
        return transaction(work);
      };
    };
    const inOrg = { organizationId };
    for (const [refusal, write, prepare] of [
      [
        "CONVERSATION_NOT_FOUND",
        ({ conversationId }: Target) =>
          api.sendHelpdeskMessage({ body: { ...inOrg, conversationId, body: "LATE" }, headers }),
      ],
      [
        // Only its version decides here. That the team does too is the next test.
        "TICKET_CONFLICT",
        ({ ticketId }: Target) =>
          api.updateHelpdeskTicket({ body: { ...inOrg, ticketId, subject: "LATE" }, headers }),
      ],
      [
        "TICKET_NOT_FOUND",
        ({ ticketId }: Target) =>
          api.createHelpdeskConversation({
            body: { ...inOrg, ticketId, channel: "late" },
            headers,
          }),
        beforeTransaction,
      ],
    ] as const) {
      const target = await file({ teamId: red });
      const { ticketId, conversationId } = target;
      const written = async () => [
        (await api.getHelpdeskTicket({ query: { ...inOrg, ticketId }, headers: boss })).subject,
        (await api.listHelpdeskConversations({ query: { ...inOrg, ticketId }, headers: boss }))
          .items.length,
        (await api.listHelpdeskMessages({ query: { ...inOrg, conversationId }, headers: boss }))
          .items.length,
      ];
      let moved = false;
      // The assignee stays nobody. Only the team changes.
      between = async () => {
        await assign(ticketId, { teamId: blue });
        moved = true;
      };
      prepare?.();
      expect(await codeOf(write(target))).toBe(refusal);
      expect(moved).toBe(true);
      expect(await written()).toEqual(["SUBJECT", 1, 1]);
    }
  });
});

test("a ticket change is refused because of the team, also with the right version", async () => {
  const { api, organizationId, rita, boss, blue, file, assign, red } = await setup();
  const { ticketId } = await file({ teamId: red });
  const inOrg = { organizationId, ticketId };
  const read = async () =>
    (await api.getHelpdeskTicket({ query: inOrg, headers: boss })) as { version: number };
  const update = (subject: string, expectedVersion: number, headers = rita.headers) =>
    api.updateHelpdeskTicket({ body: { ...inOrg, subject, expectedVersion }, headers });

  const seen = await read();
  await update("while it is theirs", seen.version);
  const own = await read();
  // Whoever moves a ticket changes its version. That is why a request that read it earlier fails.
  await assign(ticketId, { teamId: blue });
  const moved = await read();
  expect(moved.version).toBe(own.version + 1);

  // The version is right, so only the team can refuse this. It does so as if there was no ticket.
  expect(await codeOf(update("LATE", moved.version))).toBe("TICKET_NOT_FOUND");
  expect(
    await codeOf(
      api.assignHelpdeskTicket({ body: { ...inOrg, teamId: red }, headers: rita.headers }),
    ),
  ).toBe("TICKET_NOT_FOUND");
  expect(await read()).toEqual(moved);

  // The same request with the same version, from somebody who may see it.
  await update("allowed", moved.version, boss);
  // Back in their team, they may again.
  await assign(ticketId, { teamId: red });
  await update("theirs again", (await read()).version);
  expect(await read()).toMatchObject({ subject: "theirs again", teamId: red });
});

test("the filter `unassigned` asks for no agent, the view `unassigned` for no agent and no team", async () => {
  const { boss, rita, tickets, list } = await setup();
  const { mine, team, free, hidden } = tickets;
  const ids = (...found: { ticketId: string }[]) => found.map(({ ticketId }) => ticketId).sort();
  const listed = async (query: object, headers = boss) => (await list(query, headers)).sort();

  expect(await listed({})).toEqual(ids(mine, team, free, hidden));
  expect(await listed({ unassigned: true })).toEqual(ids(team, free));
  expect(await listed({ view: "unassigned" })).toEqual(ids(free));
  // A filter narrows a view.
  expect(await listed({ view: "unassigned", unassigned: true })).toEqual(ids(free));
  expect(await listed({ view: "team", unassigned: true }, rita.headers)).toEqual(ids(team));
  // It never widens one: the free ticket has no agent either, but this one may not see it.
  expect(await listed({ unassigned: true }, rita.headers)).toEqual([]);
});

test("a ticket of a deleted team is in no team's list and does not count as unassigned", async () => {
  // How it is today, not how it must be: see HD-08. A change should be a decision.
  const { api, organizationId, boss, rita, colleague, red, tickets, list } = await setup();
  const { ticketId } = tickets.team;
  expect(await list({ view: "team" })).toEqual([ticketId]);
  await api.removeTeam({ body: { teamId: red, organizationId }, headers: boss });

  for (const { headers } of [rita, colleague]) {
    expect(await list({ view: "team" }, headers)).not.toContain(ticketId);
  }
  expect(await list({ view: "unassigned" }, boss)).toEqual([tickets.free.ticketId]);
  const query = { organizationId, ticketId };
  expect(await codeOf(api.getHelpdeskTicket({ query, headers: rita.headers }))).toBe(
    "TICKET_NOT_FOUND",
  );

  // With `ticket:read` it is found, also by the team that no longer exists, and can be repaired.
  expect(await list({}, boss)).toContain(ticketId);
  expect(await list({ teamId: red }, boss)).toEqual([ticketId]);
  expect(await api.getHelpdeskTicket({ query, headers: boss })).toMatchObject({
    assigneeId: null,
    teamId: red,
  });
  await api.assignHelpdeskTicket({ body: { ...query, teamId: null }, headers: boss });
  expect(await list({ view: "unassigned" }, boss)).toContain(ticketId);
});

test("a full agent may narrow a list to their tickets or teams", async () => {
  const { list, colleague, tickets } = await setup();
  const { headers } = colleague;
  expect(await list({}, headers)).toHaveLength(4);
  expect(await list({ view: "assigned" }, headers)).toEqual([tickets.hidden.ticketId]);
  expect(await list({ view: "team" }, headers)).toEqual([tickets.hidden.ticketId]);
  expect(await list({ view: "unassigned" }, headers)).toEqual([tickets.free.ticketId]);
});

test("conversation:read opens no conversation by itself", async () => {
  let permissions: readonly HelpdeskPermission[] = HELPDESK_PERMISSIONS;
  const auth = await createAuth({
    agents: { resolveRoles: () => [...permissions] },
    roles: Object.fromEntries(HELPDESK_PERMISSIONS.map((name) => [name, [name]])),
  });
  const { headers } = await signUp(auth);
  const { ticket, conversation } = await auth.api.createHelpdeskCustomerTicket({
    body: { subject: "S", body: "B" },
    headers,
  });
  const list = () => [
    auth.api.listHelpdeskConversations({ query: { ticketId: ticket.id }, headers }),
    auth.api.listHelpdeskMessages({ query: { conversationId: conversation.id }, headers }),
  ];
  for (const { items } of await Promise.all(list())) expect(items).toHaveLength(1);
  permissions = ["conversation:read", "message:read-internal"];
  expect(await Promise.all(list().map(codeOf))).toEqual([
    "HELPDESK_FORBIDDEN",
    "HELPDESK_FORBIDDEN",
  ]);
  permissions = ["conversation:read", "ticket:read-assigned"];
  expect(await Promise.all(list().map(codeOf))).toEqual([
    "TICKET_NOT_FOUND",
    "CONVERSATION_NOT_FOUND",
  ]);
});
