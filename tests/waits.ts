import { expect, test } from "bun:test";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import type { HelpdeskOptions } from "../src/index.js";
import { repositoryOf, signUp, type TestAuth, type TestUser } from "./harness.js";
import { integrationOptions } from "./integration-options.js";

type Rows = Record<string, unknown>[];
interface Pools {
  /** For the operation that is held open. */
  holder: BetterAuthOptions["database"];
  /** For everybody else. Gives up on a lock after a second. */
  others: BetterAuthOptions["database"];
  query(sql: string): Promise<Rows>;
}
const TICKETS = 20_000;
const CONTACTS = 5000;

/**
 * Holds deletions and merges open right before they commit, and lets others work meanwhile. The
 * tables are large enough that MySQL looks for 100 ids by the index: with a few hundred rows it
 * may lock all of them, see docs/DATABASE-DESIGN.md. Needs a database of its own.
 */
export function waitsTest(name: string, pools: Pools, generateId?: "serial") {
  const { query } = pools;
  const options: HelpdeskOptions = { customers: { allowAnonymous: true, canSubmit: () => true } };
  const open = (database: BetterAuthOptions["database"], more: HelpdeskOptions = {}) =>
    betterAuth(
      integrationOptions(database, { ...options, ...more }, generateId),
    ) as unknown as TestAuth;
  const id = (letter: string, n: string) => (generateId ? n : `MD5(CONCAT('${letter}', ${n}))`);

  test(`${name}: nobody waits for a deletion or merge that is about somebody else`, async () => {
    const auth = open(pools.others);
    const signedUp = [await signUp(auth), await signUp(auth), await signUp(auth)];
    // The lowest id of all users is next to "nobody" in the index of assignees.
    signedUp.sort((a, b) => Number(a.id) - Number(b.id) || a.id.localeCompare(b.id, "en"));
    const [busy, idle, agent] = signedUp as [TestUser, TestUser, TestUser];
    const { api } = auth;
    const { headers } = agent;
    const visit = (email = `${crypto.randomUUID()}@example.com`) =>
      api.ingestHelpdeskTicket({ body: { email, subject: "S", body: "B" } });
    await visit();
    await query("CREATE TABLE numbers (n INT PRIMARY KEY)");
    await query("INSERT INTO numbers VALUES (1)");
    for (let have = 1; have < TICKETS; have *= 2) {
      await query(
        `INSERT INTO numbers SELECT n + ${have} FROM numbers WHERE n + ${have} <= ${TICKETS}`,
      );
    }
    // Contacts 1 to 4 have 250 tickets each, the others four or less.
    const owner = `(1000 + CASE WHEN n <= 1000 THEN 1 + n % 4 ELSE 5 + n % ${CONTACTS - 5} END)`;
    await query(`INSERT INTO \`helpdeskContact\` (\`id\`, \`scopeKey\`, \`identityKey\`, \`email\`, \`emailVerified\`, \`version\`, \`createdAt\`)
      SELECT ${id("c", "(1000 + n)")}, 'instance:default', CONCAT('email:', n), CONCAT(n, '@example.com'), FALSE, 0, NOW() FROM numbers WHERE n <= ${CONTACTS}`);
    await query(`INSERT INTO \`helpdeskTicket\` (\`id\`, \`scopeKey\`, \`contactId\`, \`subject\`, \`status\`, \`priority\`, \`assigneeId\`, \`version\`, \`dedupeKey\`, \`createdAt\`, \`updatedAt\`)
      SELECT ${id("t", "(1000 + n)")}, 'instance:default', ${id("c", owner)}, 'S', 'open', 'normal', CASE WHEN n % 100 = 0 THEN ${generateId ? busy.id : `'${busy.id}'`} ELSE NULL END, 1, CONCAT('t', n), NOW(), NOW() FROM numbers`);
    await query(`INSERT INTO \`helpdeskConversation\` (\`id\`, \`scopeKey\`, \`ticketId\`, \`contactId\`, \`channel\`, \`createdAt\`)
      SELECT ${id("v", "(1000 + n)")}, 'instance:default', ${id("t", "(1000 + n)")}, ${id("c", owner)}, 'api', NOW() FROM numbers`);
    await query(`INSERT INTO \`helpdeskMessage\` (\`id\`, \`scopeKey\`, \`conversationId\`, \`authorType\`, \`authorContactId\`, \`visibility\`, \`body\`, \`dedupeKey\`, \`createdAt\`)
      SELECT ${id("m", "(1000 + n)")}, 'instance:default', ${id("v", "(1000 + n)")}, 'contact', ${id("c", owner)}, 'public', 'B', CONCAT('m', n), NOW() FROM numbers`);
    await query(`INSERT INTO \`helpdeskAccessToken\` (\`id\`, \`scopeKey\`, \`tokenHash\`, \`ticketId\`, \`contactId\`, \`expiresAt\`, \`createdAt\`)
      SELECT ${id("a", "(1000 + n)")}, 'instance:default', CONCAT('h', n), ${id("t", "(1000 + n)")}, ${id("c", owner)}, '2037-01-01', NOW() FROM numbers`);
    for (const table of ["Contact", "Ticket", "Conversation", "Message", "AccessToken"]) {
      if (name.startsWith("MySQL")) await query(`ANALYZE TABLE \`helpdesk${table}\``);
      else {
        await query(`ANALYZE \`helpdesk${table}\``);
        if (generateId) {
          await query(`SELECT setval(pg_get_serial_sequence('"helpdesk${table}"', 'id'), 50000)`);
        }
      }
    }
    const contact = async (n: number) =>
      String(
        (await query(`SELECT id FROM \`helpdeskContact\` WHERE \`identityKey\` = 'email:${n}'`))[0]
          ?.id,
      );

    let held = Promise.withResolvers<void>();
    let release = Promise.withResolvers<void>();
    const own = await repositoryOf(open(pools.holder));
    const transaction: typeof own.transaction = (work) =>
      own.transaction(async (tx) => {
        const result = await work(tx);
        held.resolve();
        await release.promise;
        return result;
      });
    const holder = open(pools.holder, {
      repository: {
        ...own,
        transaction,
        // It commits each of its steps. Together they hold at least as much.
        forgetUser: (userId) => transaction((tx) => tx.forgetUser(userId)),
      },
    });
    const { internalAdapter } = await holder.$context;

    const known = `known-${crypto.randomUUID()}@example.com`;
    const { conversation, ticket } = await visit(known);
    const others: [string, () => Promise<unknown>][] = [
      ["a new visitor", () => visit()],
      ["a known visitor", () => visit(known)],
      [
        "an agent's reply",
        () =>
          api.sendHelpdeskMessage({
            body: { conversationId: conversation.id, body: "R" },
            headers,
          }),
      ],
      [
        "an assignment",
        () =>
          api.assignHelpdeskTicket({
            body: { ticketId: ticket.id, assigneeId: agent.id },
            headers,
          }),
      ],
      [
        "a new contact",
        () =>
          api.createHelpdeskContact({
            body: { email: `${crypto.randomUUID()}@example.com` },
            headers,
          }),
      ],
    ];
    const erase = (contactId: string, mode: "erase" | "anonymize" = "erase") =>
      holder.api.deleteHelpdeskContact({ body: { contactId, mode }, headers });
    const merge = (sourceId: string, targetId: string) =>
      holder.api.mergeHelpdeskContacts({ body: { sourceId, targetId }, headers });
    const [first, second, third, fourth] = [
      await contact(1),
      await contact(2),
      await contact(3),
      await contact(4),
    ];
    const newest = String((await visit()).ticket.contactId);
    const newer = String((await visit()).ticket.contactId);
    // An account with an open link, whose address changes.
    const account = await signUp(auth);
    const linked = await api.createHelpdeskCustomerTicket({
      body: { subject: "S", body: "B" },
      headers: account.headers,
    });
    await api.issueHelpdeskAccessToken({ body: { ticketId: linked.ticket.id } });
    const operations: [string, () => Promise<unknown>][] = [
      ["erasing the newest contact", () => erase(newest)],
      ["merging the newest contact", () => merge(newer, fourth)],
      ["merging 250 tickets", () => merge(first, second)],
      ["merging 500 tickets, and one that was merged", () => merge(second, third)],
      ["erasing 750 tickets, and two that were merged", () => erase(third)],
      ["anonymizing, and one that was merged", () => erase(fourth, "anonymize")],
      [
        "changing an address",
        () =>
          internalAdapter.updateUser(account.id, { email: `${crypto.randomUUID()}@example.com` }),
      ],
      ["deleting a user without tickets", () => internalAdapter.deleteUser(idle.id)],
      ["deleting a user with 200 tickets", () => internalAdapter.deleteUser(busy.id)],
    ];
    const waited: string[] = [];
    for (const [what, operation] of operations) {
      held = Promise.withResolvers<void>();
      release = Promise.withResolvers<void>();
      const running = operation();
      await Promise.race([held.promise, running]);
      for (const [who, request] of others) {
        await request().catch((error) => {
          waited.push(`${who}, for ${what}: ${error.body?.code ?? error.code ?? error}`);
        });
      }
      release.resolve();
      await running;
    }
    expect(waited).toEqual([]);
  }, 120_000);
}
