import { afterAll, expect, test } from "bun:test";
import { betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { Pool } from "pg";
import { signUp } from "./harness.js";
import { integrationOptions, organizationOptions } from "./integration-options.js";
import { integrationSuite } from "./integration-suite.js";
import { organizationSuite } from "./organization-suite.js";
import { CLEANUP_POSTGRES, tokenCleanupTest } from "./token-cleanup.js";

// Not part of `bun test tests`: needs a server. Fails rather than skips without one, so
// a green run always means PostgreSQL was tested. Works in its own schemas.
const connectionString = process.env.TEST_POSTGRES_URL;
if (!connectionString) throw new Error("Set TEST_POSTGRES_URL to a disposable database");

for (const generateId of [undefined, "uuid", "serial"] as const) {
  const schema = `helpdesk_test_${generateId ?? "default"}_${Date.now()}`;
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  await pool.query(`CREATE SCHEMA ${schema}`);
  afterAll(async () => {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  });
  const options = organizationOptions(pool, {}, generateId);
  await (await getMigrations(options)).runMigrations();
  integrationSuite(`PostgreSQL, ${generateId ?? "default"} ids`, pool, generateId);
  organizationSuite(`PostgreSQL, ${generateId ?? "default"} ids`, pool, generateId);
  tokenCleanupTest(
    `PostgreSQL, ${generateId ?? "default"} ids`,
    pool,
    () => pool.query(CLEANUP_POSTGRES),
    generateId,
  );

  test(`pages through microseconds that other tools wrote, with ${generateId ?? "default"} ids`, async () => {
    const auth = betterAuth(integrationOptions(pool, {}, generateId));
    const { id, headers } = await signUp(auth);
    const file = () =>
      auth.api.createHelpdeskCustomerTicket({ body: { subject: "S", body: "B" }, headers });
    const expected: string[] = [];
    for (let i = 0; i < 12; i++) expected.push((await file()).ticket.id);
    await pool.query(
      `UPDATE "helpdeskTicket" SET "createdAt" = '2026-01-01T00:00:00.123Z'::timestamptz
         + (random() * 999)::int * interval '1 microsecond'
       WHERE "contactId" IN (SELECT id FROM "helpdeskContact" WHERE "userId" = $1)`,
      [id],
    );
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await auth.api.listHelpdeskCustomerTickets({
        query: { limit: 5, ...(cursor && { cursor }) },
        headers,
      });
      seen.push(...page.items.map((ticket) => ticket.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(seen.sort()).toEqual(expected.sort());
  });

  test(`the ${generateId ?? "default"} migration creates the declared indexes and nothing remains to migrate`, async () => {
    const { rows } = await pool.query("SELECT indexdef FROM pg_indexes WHERE schemaname = $1", [
      schema,
    ]);
    const indexes = rows.map((row) => row.indexdef as string).join("\n");
    expect(indexes).toMatch(/UNIQUE INDEX .*"helpdeskContact" .*"scopeKey", "identityKey"/);
    expect(indexes).toMatch(/"helpdeskMessage" .*"scopeKey", "conversationId", "createdAt"/);
    const pending = await getMigrations(options);
    expect([pending.toBeCreated, pending.toBeAdded, pending.toBeAddedIndexes]).toEqual([
      [],
      [],
      [],
    ]);
  });
}

test("ids from before a switch to UUIDs keep working", async () => {
  const schema = `helpdesk_test_switched_${Date.now()}`;
  const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
  await pool.query(`CREATE SCHEMA ${schema}`);
  try {
    // Text columns with random ids, which Better Auth's migrations do not convert.
    await (await getMigrations(integrationOptions(pool))).runMigrations();
    const before = betterAuth(integrationOptions(pool));
    const { id, headers } = await signUp(before);
    const file = () =>
      before.api.createHelpdeskCustomerTicket({ body: { subject: "S", body: "B" }, headers });
    const { ticket } = await file();
    await file();

    const { api } = betterAuth(integrationOptions(pool, {}, "uuid"));
    const assigned = await api.assignHelpdeskTicket({
      body: { ticketId: ticket.id, assigneeId: id },
      headers,
    });
    expect(assigned.assigneeId).toBe(id);
    const first = await api.listHelpdeskTickets({ query: { limit: 1 }, headers });
    const cursor = first.nextCursor as string;
    const second = await api.listHelpdeskTickets({ query: { limit: 1, cursor }, headers });
    expect(second.items).toHaveLength(1);
    expect(second.items[0]?.id).not.toBe(first.items[0]?.id as string);
  } finally {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  }
});
