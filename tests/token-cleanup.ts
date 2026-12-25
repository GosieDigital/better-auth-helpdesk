import { expect, test } from "bun:test";
import { type BetterAuthOptions, betterAuth, type DBAdapter } from "better-auth";
import { http, signUp } from "./harness.js";
import { integrationOptions } from "./integration-options.js";

/** For SQLite and MySQL, as `.changeset/tokens-and-ticket-changes.md` prints it. */
export const CLEANUP = `DELETE FROM helpdeskAccessToken
WHERE contactId IN (SELECT id FROM helpdeskContact WHERE userId IS NOT NULL);`;

/** For PostgreSQL, from the same place. */
export const CLEANUP_POSTGRES = `DELETE FROM "helpdeskAccessToken"
WHERE "contactId" IN (SELECT "id" FROM "helpdeskContact" WHERE "userId" IS NOT NULL);`;

/** Deletes tokens of other tests as well, so it needs a database that no other test uses meanwhile. */
export function tokenCleanupTest(
  name: string,
  database: BetterAuthOptions["database"],
  cleanUp: () => unknown,
  generateId?: "uuid" | "serial",
) {
  test(`${name}: the cleanup after 0.0.3 ends every token of an account, and none of a visitor`, async () => {
    const options = { customers: { allowAnonymous: true } };
    const auth = betterAuth(integrationOptions(database, options, generateId));
    const adapter = (await auth.$context).adapter as unknown as DBAdapter;
    const address = () => `${crypto.randomUUID()}@example.com`;
    const issue = async (ticketId: string) =>
      (await auth.api.issueHelpdeskAccessToken({ body: { ticketId } })).accessToken;
    const read = async ({ ticketId, token }: { ticketId: string; token: string }) =>
      (
        await http(auth, "GET", `/helpdesk/customer/ticket/get?ticketId=${ticketId}`, {
          headers: new Headers({ "x-helpdesk-token": token }),
        })
      ).status;
    const account = async () => {
      const user = await signUp(auth, address());
      const { ticket } = await auth.api.createHelpdeskCustomerTicket({
        body: { subject: "S", body: "B" },
        headers: user.headers,
      });
      return { user, ticketId: ticket.id, token: await issue(ticket.id) };
    };

    const [moved, stayed] = [await account(), await account()];
    const { ticket, accessToken } = await auth.api.createHelpdeskCustomerTicket({
      body: { email: address(), subject: "S", body: "B" },
    });
    const visitor = { ticketId: ticket.id, token: accessToken ?? "" };
    // What 0.0.3 left behind: the account and the contact have the new address, the token stayed.
    const email = address();
    const [byId, byUser] = ["id", "userId"].map((field) => [{ field, value: moved.user.id }]);
    await adapter.update({ model: "user", where: byId ?? [], update: { email } });
    await adapter.update({ model: "helpdeskContact", where: byUser ?? [], update: { email } });
    expect([await read(moved), await read(stayed), await read(visitor)]).toEqual([200, 200, 200]);

    await cleanUp();
    // Also the one that was still right.
    expect([await read(moved), await read(stayed), await read(visitor)]).toEqual([401, 401, 200]);
    for (const { ticketId } of [moved, stayed]) {
      expect(await read({ ticketId, token: await issue(ticketId) })).toBe(200);
    }
  });
}
