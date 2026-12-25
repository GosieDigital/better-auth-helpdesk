import { describe, expect, test } from "bun:test";
import { type BetterAuthOptions, betterAuth, type DBAdapter } from "better-auth";
import type { HelpdeskOptions } from "../src/index.js";
import { createBetterAuthRepository } from "../src/repositories/better-auth.js";
import {
  codeOf,
  createOrganization,
  http,
  respell,
  signUp,
  type TestAuth,
  type TestUser,
} from "./harness.js";
import { organizationOptions } from "./integration-options.js";

/** Organizations and teams on a real database, with the actual `organization()` plugin. */
export function organizationSuite(
  name: string,
  database: BetterAuthOptions["database"],
  generateId?: "uuid" | "serial",
) {
  const instance = (options?: HelpdeskOptions) =>
    betterAuth(organizationOptions(database, options, generateId)) as unknown as TestAuth;

  describe(`organizations: ${name}`, () => {
    async function setup(options?: HelpdeskOptions) {
      const auth = instance(options);
      const org = await createOrganization(auth, crypto.randomUUID());
      const { id: organizationId, owner } = org;
      const file = async (headers = owner.headers) => {
        const { contact } = await auth.api.createHelpdeskContact({
          body: { organizationId, email: `${crypto.randomUUID()}@example.com` },
          headers: owner.headers,
        });
        return auth.api.createHelpdeskTicket({
          body: { organizationId, contactId: contact.id, subject: "S", body: "B" },
          headers,
        });
      };
      return { auth, org, organizationId, owner, file };
    }

    test("assigns teams of the organization, and no others", async () => {
      const { auth, organizationId, owner, file } = await setup();
      const other = await setup();
      const teamIn = ({ organizationId, owner }: typeof other) =>
        auth.api.createTeam({ body: { name: "Team", organizationId }, headers: owner.headers });
      const { ticket } = await file();
      const assign = async (teamId: string) =>
        auth.api.assignHelpdeskTicket({
          body: { organizationId, ticketId: ticket.id, teamId },
          headers: owner.headers,
        });
      const team = await teamIn({ ...other, organizationId, owner });
      expect((await assign(String(team.id))).teamId).toBe(String(team.id));
      expect(await codeOf(assign(String((await teamIn(other)).id)))).toBe("INVALID_TEAM");
      const second = String((await teamIn({ ...other, organizationId, owner })).id);
      const spelling = respell(second, name, generateId);
      if (spelling) expect((await assign(spelling)).teamId).toBe(second);
    });

    test("one organization's owner sees nothing of another", async () => {
      const [mine, theirs] = [await setup(), await setup()];
      const { ticket } = await theirs.file();
      const { headers } = mine.owner;
      const query = { organizationId: mine.organizationId };
      expect((await mine.auth.api.listHelpdeskTickets({ query, headers })).items).toEqual([]);
      expect(
        await codeOf(
          mine.auth.api.getHelpdeskTicket({ query: { ...query, ticketId: ticket.id }, headers }),
        ),
      ).toBe("TICKET_NOT_FOUND");
    });

    test("a new address of an account ends its tokens in every organization, and no others", async () => {
      const auth = instance({ customers: { canSubmit: () => true } });
      const [user, other] = [await signUp(auth), await signUp(auth)];
      const organizations = [
        await createOrganization(auth, crypto.randomUUID()),
        await createOrganization(auth, crypto.randomUUID()),
      ];
      const holds = async ({ headers }: TestUser, organizationId: string) => {
        const { ticket } = await auth.api.createHelpdeskCustomerTicket({
          body: { organizationId, subject: "S", body: "B" },
          headers,
        });
        const { accessToken } = await auth.api.issueHelpdeskAccessToken({
          body: { organizationId, ticketId: ticket.id },
        });
        return async () =>
          (
            await http(auth, "GET", `/helpdesk/customer/ticket/get?ticketId=${ticket.id}`, {
              headers: new Headers({ "x-helpdesk-token": accessToken }),
            })
          ).status;
      };
      const context = await auth.$context;
      const adapter = context.adapter as unknown as DBAdapter;
      const email = () => `${crypto.randomUUID()}@example.com`;
      for (const change of [
        () => context.internalAdapter.updateUser(user.id, { email: email() }),
        () =>
          adapter.update({
            model: "user",
            where: [{ field: "id", value: user.id }],
            update: { email: email() },
          }),
      ]) {
        const reads: (() => Promise<number>)[] = [];
        for (const { id } of organizations) reads.push(await holds(user, id));
        for (const { id } of organizations) reads.push(await holds(other, id));
        const all = () => Promise.all(reads.map((read) => read()));
        expect(await all()).toEqual([200, 200, 200, 200]);
        await change();
        expect(await all()).toEqual([401, 401, 200, 200]);
      }
    });

    test("what one organization does to the same people leaves another's rows as they were", async () => {
      const auth = instance({ customers: { allowAnonymous: true, canSubmit: () => true } });
      const { api } = auth;
      const adapter = (await auth.$context).adapter as unknown as DBAdapter;
      const [mine, theirs] = [await setup(), await setup()];
      const account = await signUp(auth);
      const agent = await signUp(auth);
      const emails = [account.email, "one@example.com", "two@example.com"];
      const contacts: Record<string, string[]> = {};
      const file = (organizationId: string, email: string, idempotencyKey: string) =>
        api.ingestHelpdeskTicket({
          body: {
            organizationId,
            email,
            subject: "S",
            body: "B",
            idempotencyKey,
            issueAccessToken: true,
          },
        });
      for (const { org, organizationId, owner } of [mine, theirs]) {
        await org.join("admin", agent);
        await api.createHelpdeskCustomerTicket({
          body: { organizationId, subject: "Own", body: "B" },
          headers: account.headers,
        });
        const ids: string[] = [];
        for (const email of emails) {
          const { ticket } = await file(organizationId, email, `same-key-${email}`);
          if (!ids.includes(String(ticket.contactId))) ids.push(String(ticket.contactId));
          await api.assignHelpdeskTicket({
            body: { organizationId, ticketId: ticket.id, assigneeId: agent.id },
            headers: owner.headers,
          });
        }
        contacts[organizationId] = ids;
      }
      const rows = async () => {
        const all: Record<string, unknown[]> = {};
        for (const model of ["Contact", "Ticket", "Conversation", "Message", "AccessToken"]) {
          const found = await adapter.findMany<{ id: string }>({
            model: `helpdesk${model}`,
            where: [{ field: "scopeKey", value: `organization:${theirs.organizationId}` }],
            limit: 1000,
          });
          all[model] = found.sort((a, b) => (String(a.id) < String(b.id) ? -1 : 1));
        }
        return JSON.stringify(all);
      };
      const before = await rows();
      const { organizationId, owner } = mine;
      const { headers } = owner;
      const [first = "", second = "", third = ""] = contacts[organizationId] ?? [];
      await api.updateHelpdeskContact({
        body: { organizationId, contactId: second, email: `${crypto.randomUUID()}@example.com` },
        headers,
      });
      expect(await rows()).toBe(before);
      await api.mergeHelpdeskContacts({
        body: { organizationId, sourceId: second, targetId: third },
        headers,
      });
      expect(await rows()).toBe(before);
      await api.deleteHelpdeskContact({
        body: { organizationId, contactId: first, mode: "anonymize" },
        headers,
      });
      expect(await rows()).toBe(before);
      const mineLeft = await api.listHelpdeskContacts({ query: { organizationId }, headers });
      for (const contactId of [first, ...mineLeft.items.map(({ id }) => id)]) {
        await api.deleteHelpdeskContact({
          body: { organizationId, contactId, mode: "erase" },
          headers,
        });
      }
      expect(await rows()).toBe(before);
      const { items } = await api.listHelpdeskContacts({ query: { organizationId }, headers });
      expect(items).toEqual([]);
      // The key of somebody else in another organization still finds what is stored there.
      const again = await file(
        theirs.organizationId,
        "two@example.com",
        "same-key-two@example.com",
      );
      expect(before).toContain(String(again.ticket.id));
    });

    describe("a ticket change that was under way", () => {
      type Way = "assigned" | "team" | "admin";
      const ALL = ["update", "assign"] as const;

      async function world() {
        let meanwhile = async (): Promise<unknown> => null;
        const auth = instance({
          hooks: {
            beforeTicketUpdate: async () => {
              const work = meanwhile;
              meanwhile = async () => null;
              await work();
            },
          },
        });
        const { api } = auth;
        const context = await auth.$context;
        const adapter = context.adapter as unknown as DBAdapter;
        const org = await createOrganization(auth, crypto.randomUUID());
        const { headers } = org.owner;
        const organizationId = org.id;
        const team = async (name: string) =>
          String((await api.createTeam({ body: { name, organizationId }, headers })).id);
        const [red, blue] = [await team("red"), await team("blue")];
        const { contact } = await api.createHelpdeskContact({
          body: { organizationId, email: "c@example.com" },
          headers,
        });
        return {
          red,
          blue,
          during: (work: () => Promise<unknown>) => {
            meanwhile = work;
          },
          /** Somebody who sees a ticket of the red team, for one of three reasons. */
          async agent(way: Way) {
            const user = await org.join(way === "admin" ? "admin" : "member");
            const membership = { teamId: red, userId: user.id, organizationId };
            if (way === "team") await api.addTeamMember({ body: membership, headers });
            const { ticket } = await api.createHelpdeskTicket({
              body: { organizationId, contactId: contact.id, subject: "SUBJECT", body: "B" },
              headers,
            });
            const ticketId = ticket.id;
            const assigneeId = way === "assigned" ? user.id : null;
            await api.assignHelpdeskTicket({
              body: { organizationId, ticketId, teamId: red, assigneeId },
              headers,
            });
            return {
              id: user.id,
              read: async () => {
                const query = { organizationId, ticketId };
                const now = await api.getHelpdeskTicket({ query, headers });
                return { subject: now.subject, assigneeId: now.assigneeId, teamId: now.teamId };
              },
              attempt: (what: (typeof ALL)[number]) => {
                const mine = { organizationId, ticketId };
                const call: Promise<unknown> =
                  what === "update"
                    ? api.updateHelpdeskTicket({
                        body: { ...mine, subject: "LATE" },
                        headers: user.headers,
                      })
                    : // Would leave them the ticket for good.
                      api.assignHelpdeskTicket({
                        body: {
                          ...mine,
                          assigneeId: way === "admin" ? null : user.id,
                          teamId: null,
                        },
                        headers: user.headers,
                      });
                return call.then(
                  () => "ok",
                  (error) => error.body?.code ?? error.status ?? String(error),
                );
              },
              /** As a script of the host would. */
              sql: async (raise: boolean) => {
                const where = [{ field: "id", value: ticketId }];
                const model = "helpdeskTicket";
                const stored = await adapter.findOne<{ version: number }>({ model, where });
                const version = (stored?.version ?? 0) + 1;
                const update = { teamId: blue, ...(raise && { version }) };
                await adapter.update({ model, where, update });
              },
              move: () =>
                api.assignHelpdeskTicket({
                  body: { organizationId, ticketId, teamId: blue },
                  headers,
                }),
              deleteAccount: () => context.internalAdapter.deleteUser(user.id),
              leaveOrganization: () =>
                api.removeMember({
                  body: { memberIdOrEmail: user.email, organizationId },
                  headers,
                }),
              leaveTeam: () => api.removeTeamMember({ body: membership, headers }),
            };
          },
        };
      }

      for (const way of ["assigned", "team", "admin"] as const) {
        test(`is refused if the ticket was given to another team: ${way}`, async () => {
          const { agent, during, red, blue } = await world();
          for (const what of ALL) {
            for (const how of ["plugin", "sql", "sql with version"] as const) {
              const it = await agent(way);
              const before = await it.read();
              expect(before.teamId).toBe(red);
              during(() => (how === "plugin" ? it.move() : it.sql(how !== "sql")));
              const answer = await it.attempt(what);
              // Whoever may see all tickets may still see this one. Only the version can tell them.
              const accepted = way === "admin" && how === "sql";
              expect([what, how, answer]).toEqual([what, how, accepted ? "ok" : "TICKET_CONFLICT"]);
              if (!accepted) expect(await it.read()).toEqual({ ...before, teamId: blue });
            }
          }
        });
      }

      test("is refused if the ticket was the agent's own and their account is gone", async () => {
        const { agent, during, red } = await world();
        for (const what of ALL) {
          const it = await agent("assigned");
          during(it.deleteAccount);
          // To themselves, with foreign keys or without: there is nobody to assign to.
          expect(await it.attempt(what)).toBe("TICKET_CONFLICT");
          expect(await it.read()).toEqual({ subject: "SUBJECT", assigneeId: null, teamId: red });
        }
      });

      // What docs/SECURITY.md says about requests that are under way.
      for (const [way, end] of [
        ["team", "deleteAccount"],
        ["team", "leaveTeam"],
        ["team", "leaveOrganization"],
        ["admin", "deleteAccount"],
      ] as const) {
        test(`still ends, and is the last one: ${way}, ${end}`, async () => {
          const { agent, during, red } = await world();
          const next = {
            leaveTeam: "TICKET_NOT_FOUND",
            leaveOrganization: "HELPDESK_FORBIDDEN",
            deleteAccount: "UNAUTHORIZED",
          }[end];

          const it = await agent(way);
          during(it[end]);
          expect(await it.attempt("update")).toBe("ok");
          expect(await it.read()).toEqual({ subject: "LATE", assigneeId: null, teamId: red });
          expect(await it.attempt("update")).toBe(next);

          const other = await agent(way);
          during(other[end]);
          const assigned = await other.attempt("assign");
          if (end !== "deleteAccount") {
            // An assignment outlasts the team, whenever it was made. Without a membership, it is of no use.
            expect([assigned, (await other.read()).assigneeId]).toEqual(["ok", other.id]);
            expect(await other.attempt("update")).toBe(end === "leaveTeam" ? "ok" : next);
          } else {
            // Nobody can assign to an account that is gone, not even its owner.
            expect(assigned).toBe(way === "team" ? "INVALID_ASSIGNEE" : "ok");
            expect((await other.read()).assigneeId).toBeNull();
            expect(await other.attempt("update")).toBe(next);
          }
        });
      }
    });

    describe("a restricted agent", () => {
      const team = async ({ auth, org }: Awaited<ReturnType<typeof setup>>, member?: TestUser) => {
        const { id } = await auth.api.createTeam({
          body: { name: crypto.randomUUID(), organizationId: org.id },
          headers: org.owner.headers,
        });
        if (member) {
          await auth.api.addTeamMember({
            body: { teamId: String(id), userId: member.id, organizationId: org.id },
            headers: org.owner.headers,
          });
        }
        return String(id);
      };
      const list = async (
        { auth, organizationId }: Awaited<ReturnType<typeof setup>>,
        { headers }: TestUser,
        view: "assigned" | "team",
      ) =>
        (
          await auth.api.listHelpdeskTickets({ query: { organizationId, view }, headers })
        ).items.map(({ id }) => id);

      test("without any team gets an empty page, not an error", async () => {
        const context = await setup();
        await context.file();
        const agent = await context.org.join("member");
        expect(await list(context, agent, "team")).toEqual([]);
        expect(await list(context, agent, "assigned")).toEqual([]);
      });

      test("sees their own and their teams' tickets, and nothing of others", async () => {
        const context = await setup();
        const { auth, organizationId, owner, org, file } = context;
        const agent = await org.join("member");
        const [mine, theirs] = [await team(context, agent), await team(context)];
        const assign = async (assignment: object) => {
          const { ticket } = await file();
          await auth.api.assignHelpdeskTicket({
            body: { organizationId, ticketId: ticket.id, ...assignment },
            headers: owner.headers,
          });
          return ticket.id;
        };
        const own = await assign({ assigneeId: agent.id });
        const shared = await assign({ teamId: mine });
        const hidden = await assign({ teamId: theirs });
        expect(await list(context, agent, "assigned")).toEqual([own]);
        expect(await list(context, agent, "team")).toEqual([shared]);
        const query = { organizationId, ticketId: hidden };
        expect(await codeOf(auth.api.getHelpdeskTicket({ query, headers: agent.headers }))).toBe(
          "TICKET_NOT_FOUND",
        );
      });

      test("gains nothing from a team of another organization", async () => {
        const [here, there] = [await setup(), await setup()];
        const agent = await here.org.join("member");
        await there.org.join("member", agent);
        const foreign = await team(there, agent);
        const { ticket } = await here.file();
        // No API does this. A ticket could keep such an id after an import.
        const store = createBetterAuthRepository(
          (await here.auth.$context).adapter as unknown as DBAdapter,
        );
        const scope = { type: "organization", id: here.organizationId } as const;
        await store.tickets.update(scope, ticket.id, { teamId: foreign });
        expect(await list(here, agent, "team")).toEqual([]);
        const query = { organizationId: here.organizationId };
        const me = await here.auth.api.getHelpdeskAgent({ query, headers: agent.headers });
        expect(me.teamIds).toEqual([]);
      });

      test("is in all of their teams, also with more than 100", async () => {
        const context = await setup();
        const { auth, organizationId, org } = context;
        const agent = await org.join("member");
        const { adapter } = await auth.$context;
        const teamIds: string[] = [];
        for (let index = 0; index < 205; index++) {
          const { id } = await adapter.create<Record<string, unknown>, { id: string }>({
            model: "team",
            data: { name: `Team ${index}`, organizationId, createdAt: new Date() },
          });
          await adapter.create({
            model: "teamMember",
            data: { teamId: String(id), userId: agent.id, createdAt: new Date() },
          });
          teamIds.push(String(id));
        }
        const me = await auth.api.getHelpdeskAgent({
          query: { organizationId },
          headers: agent.headers,
        });
        expect([...me.teamIds].sort()).toEqual(teamIds.sort());
      });
    });
  });
}
