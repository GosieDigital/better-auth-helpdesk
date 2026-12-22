import { describe, expect, test } from "bun:test";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import type { HelpdeskOptions } from "../src/index.js";
import { codeOf, createOrganization, type TestAuth } from "./harness.js";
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
  });
}
