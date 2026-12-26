import { expect, test } from "bun:test";
import { createAuth, repositoryOf, signUp } from "./harness.js";

// Without `hold`, this is our own repository with parts missing, and shows how it is called. It is
// no model for MySQL: a repository without it must write by contact, as legacy-repository.ts does.
for (const [hold, last] of [
  [true, false],
  [true, true],
  [false, false],
]) {
  test(`merges and erases with a repository whose methods use this, hold: ${hold}, last attempt: ${last}`, async () => {
    const options = { agents: { resolveRoles: () => "admin" as const } };
    const { Database } = await import("bun:sqlite");
    const database = new Database(":memory:");
    const own = await repositoryOf(await createAuth(options, { database }));
    const bound = <T extends object>(part: T): T => {
      const it = { own: part } as Record<string, unknown>;
      for (const key of Object.keys(part)) {
        if (!hold && ["hold", "idsByContact"].includes(key)) continue;
        // biome-ignore lint/suspicious/noExplicitAny: any method of any part
        it[key] = function (this: any, ...input: unknown[]) {
          return this.own[key](...input);
        };
      }
      return it as T;
    };
    const wrap = (it: typeof own): typeof own => ({
      ...it,
      contacts: bound(it.contacts),
      tickets: bound(it.tickets),
      transaction: (work) => it.transaction((tx) => work(wrap(tx as typeof own))),
    });
    const repository = wrap(own);
    let looks = 0;
    const { idsByContact } = repository.tickets;
    if (idsByContact) {
      repository.tickets.idsByContact = async function (...input) {
        looks++;
        const ids = await idsByContact.apply(this, input);
        // As if each ticket had been filed right after we looked.
        return last ? [] : ids;
      };
    }
    const auth = await createAuth({ ...options, repository }, { database });
    const { headers } = await signUp(auth);
    const create = async (email: string) =>
      (await auth.api.createHelpdeskContact({ body: { email }, headers })).contact.id;
    const [sourceId, targetId] = [await create("a@example.com"), await create("b@example.com")];
    const { ticket } = await auth.api.createHelpdeskTicket({
      body: { contactId: sourceId, subject: "S", body: "B" },
      headers,
    });
    await auth.api.mergeHelpdeskContacts({ body: { sourceId, targetId }, headers });
    const query = { ticketId: ticket.id };
    expect((await auth.api.getHelpdeskTicket({ query, headers })).contactId).toBe(targetId);
    const body = { contactId: targetId, mode: "erase" as const };
    await auth.api.deleteHelpdeskContact({ body, headers });
    await expect(auth.api.getHelpdeskTicket({ query, headers })).rejects.toThrow();
    // For the contact and the merged one, in each attempt but the last.
    expect(looks).toBe(!hold ? 0 : last ? 8 : 2);
  });
}
