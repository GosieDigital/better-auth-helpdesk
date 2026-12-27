import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { DEFAULT_ROLES, type HelpdeskOptions, type HelpdeskRepository } from "../src/index.js";
import { codeOf, createAuth, repositoryOf, signUp, type TestUser } from "./harness.js";

// A repeated request returns what is stored. Only to somebody who may still see it.
async function desk(role: string) {
  const roles = new Map<string, string>();
  let beforeLook: (() => Promise<unknown>) | null = null;
  let afterLook: (() => Promise<unknown>) | null = null;
  let loseAnswer: (() => Promise<unknown>) | null = null;
  const database = new Database(":memory:");
  const options = {
    roles: {
      ...DEFAULT_ROLES,
      both: [...(DEFAULT_ROLES.restricted ?? []), "ticket:read-unassigned"],
      none: [],
    },
    agents: { resolveRoles: ({ user }) => roles.get(user.id) ?? "admin" },
  } satisfies HelpdeskOptions;
  const own = await repositoryOf(await createAuth(options, { database }));
  const repository: HelpdeskRepository = {
    ...own,
    tickets: {
      ...own.tickets,
      findByDedupeKey: async (...input) => {
        const run = beforeLook;
        beforeLook = null;
        await run?.();
        const found = await own.tickets.findByDedupeKey(...input);
        const next = afterLook;
        afterLook = null;
        await next?.();
        return found;
      },
    },
    transaction: async (work) => {
      const run = loseAnswer;
      loseAnswer = null;
      await run?.();
      const result = await own.transaction(work);
      if (run) throw new Error("connection lost");
      return result;
    },
  };
  const auth = await createAuth({ ...options, repository }, { database });
  const { api } = auth;
  const root = await signUp(auth);
  const agent = await signUp(auth);
  const other = await signUp(auth);
  const { ticket: first } = await api.ingestHelpdeskTicket({
    body: { email: "visitor@example.com", subject: "S", body: "B" },
  });
  const { contactId } = first;
  roles.set(agent.id, role);
  const assign = (ticketId: string, assigneeId: string | null) =>
    api.assignHelpdeskTicket({ body: { ticketId, assigneeId }, headers: root.headers });
  await assign(first.id, agent.id);
  const count = (table: string) =>
    (database.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return {
    api,
    root,
    other,
    contactId,
    assign,
    setRole: async (role: string) => void roles.set(agent.id, role),
    drop: async () => (await auth.$context).internalAdapter.deleteUser(agent.id),
    file: (by: TestUser = agent) =>
      api.createHelpdeskTicket({
        body: { contactId, subject: "Mine", body: "B", idempotencyKey: "same-key" },
        headers: by.headers,
      }),
    send: (conversationId: string) =>
      api.sendHelpdeskMessage({
        body: { conversationId, body: "R", idempotencyKey: "same-key" },
        headers: agent.headers,
      }),
    stored: () => [count("helpdeskTicket"), count("helpdeskMessage")],
    /** Once, right before the next request looks for its key. */
    beforeLook: (run: () => Promise<unknown>) => {
      beforeLook = run;
    },
    /** Once, right after the next request has looked for its key. */
    afterLook: (run: () => Promise<unknown>) => {
      afterLook = run;
    },
    /** Runs this, and then stores what the next request writes, but reports an error. */
    loseAnswer: (run: () => Promise<unknown>) => {
      loseAnswer = run;
    },
    authors: () =>
      database.query("SELECT authorUserId FROM helpdeskMessage WHERE authorType = 'agent'").all(),
  };
}
type Desk = Awaited<ReturnType<typeof desk>>;

describe("a repeated key, after the first request has finished", () => {
  const both = (code: string) => [code, code] as const;
  const hidden = ["TICKET_NOT_FOUND", "CONVERSATION_NOT_FOUND"] as const;
  type Change = (d: Desk, ticketId: string) => Promise<unknown>;
  const cases: [string, string, Change, readonly [string, string] | null][] = [
    ["nothing changed", "restricted", async () => {}, null],
    ["given to somebody else", "restricted", (d, id) => d.assign(id, d.other.id), hidden],
    ["assignment cleared", "restricted", (d, id) => d.assign(id, null), hidden],
    ["assignment cleared, sees unassigned", "both", (d, id) => d.assign(id, null), null],
    [
      "given to somebody else, sees unassigned",
      "both",
      (d, id) => d.assign(id, d.other.id),
      hidden,
    ],
    ["lowered to viewer", "admin", (d) => d.setRole("viewer"), both("HELPDESK_FORBIDDEN")],
    ["lowered to restricted, not assigned", "admin", (d) => d.setRole("restricted"), hidden],
    ["no role any more", "admin", (d) => d.setRole("none"), both("HELPDESK_FORBIDDEN")],
    ["account deleted", "restricted", (d) => d.drop(), both("UNAUTHORIZED")],
    ["account deleted", "admin", (d) => d.drop(), both("UNAUTHORIZED")],
    [
      "contact erased",
      "admin",
      ({ api, contactId, root: { headers } }) =>
        api.deleteHelpdeskContact({ body: { contactId, mode: "erase" }, headers }),
      ["CONTACT_NOT_FOUND", "CONVERSATION_NOT_FOUND"],
    ],
  ];
  // Without a session, Better Auth answers with a status and no code.
  const refusal = (attempt: Promise<unknown>) =>
    attempt.then(
      () => "accepted",
      (error) => error.body?.code ?? error.status,
    );
  for (const [name, role, change, refused] of cases) {
    test(`${name} (${role})`, async () => {
      const d = await desk(role);
      const { ticket, conversation } = await d.file();
      const { message } = await d.send(conversation.id);
      await change(d, ticket.id);
      const before = d.stored();
      if (refused) {
        expect(await refusal(d.file())).toBe(refused[0]);
        expect(await refusal(d.send(conversation.id))).toBe(refused[1]);
      } else {
        expect((await d.file()).ticket.id).toBe(ticket.id);
        expect((await d.send(conversation.id)).message.id).toBe(message.id);
      }
      expect(d.stored()).toEqual(before);
    });
  }

  test("somebody else's key is their own", async () => {
    const d = await desk("admin");
    const { ticket } = await d.file();
    expect((await d.file(d.other)).ticket.id).not.toBe(ticket.id);
  });
});

describe("access ends while the repeated request is running", () => {
  async function running(role: string, end: (d: Desk, ticketId: string) => Promise<unknown>) {
    const d = await desk(role);
    const { ticket } = await d.file();
    const before = d.stored();
    d.beforeLook(async () => {
      await end(d, ticket.id);
      await d.api.updateHelpdeskTicket({
        body: { ticketId: ticket.id, subject: "Changed later" },
        headers: d.root.headers,
      });
    });
    return { answer: d.file(), unchanged: () => expect(d.stored()).toEqual(before) };
  }
  for (const role of ["admin", "restricted"]) {
    test(`the account is deleted (${role}): refused`, async () => {
      const { answer, unchanged } = await running(role, (d) => d.drop());
      expect(await codeOf(answer)).toBe("HELPDESK_UNAUTHORIZED");
      unchanged();
    });
  }

  test("the ticket is given to somebody else (restricted): refused", async () => {
    const { answer, unchanged } = await running("restricted", (d, id) => d.assign(id, d.other.id));
    expect(await codeOf(answer)).toBe("TICKET_NOT_FOUND");
    unchanged();
  });

  // Documented in docs/SECURITY.md. Not a promise that anybody should build on.
  test("KNOWN LIMIT: only the role is taken away: this request ends with the rights it began with", async () => {
    const { answer, unchanged } = await running("admin", (d) => d.setRole("none"));
    expect((await answer).ticket.subject).toBe("Changed later");
    unchanged();
  });
});

test("a request that lost against another one with its key looks for the account again", async () => {
  const d = await desk("admin");
  d.afterLook(async () => {
    await d.file();
    await d.drop();
  });
  expect(await codeOf(d.file())).toBe("HELPDESK_UNAUTHORIZED");
  expect(d.stored()).toEqual([2, 2]);
});

test("the id of a deleted author goes although the answer to the commit was lost", async () => {
  const d = await desk("admin");
  // `bun:sqlite` enforces no foreign keys, so the database takes the id.
  d.loseAnswer(() => d.drop());
  expect(await codeOf(d.file())).toBe("HELPDESK_UNAUTHORIZED");
  expect(d.stored()).toEqual([2, 2]);
  expect(d.authors()).toEqual([{ authorUserId: null }]);
});
