import { describe, expect, test } from "bun:test";
import { type BetterAuthOptions, betterAuth, type DBAdapter } from "better-auth";
import type { HelpdeskOptions } from "../src/index.js";
import { createBetterAuthRepository } from "../src/repositories/better-auth.js";
import { codeOf, createOrganization, respell, type TestAuth, type TestUser } from "./harness.js";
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
