import { afterAll, expect, test } from "bun:test";
import { betterAuth, type DBAdapter } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import { Pool } from "pg";
import { helpdesk } from "../src/index.js";
import { createBetterAuthRepository } from "../src/repositories/better-auth.js";
import { signUp } from "./harness.js";
import { repositoryContract } from "./repository-contract.js";

// Not part of `bun test tests`: needs a server. Fails rather than skips without one, so
// a green run always means PostgreSQL was tested. Works in its own schema.
const connectionString = process.env.TEST_POSTGRES_URL;
if (!connectionString) throw new Error("Set TEST_POSTGRES_URL to a disposable database");

const schema = `helpdesk_test_${Date.now()}`;
const pool = new Pool({ connectionString, options: `-c search_path=${schema}` });
await pool.query(`CREATE SCHEMA ${schema}`);
afterAll(async () => {
  await pool.query(`DROP SCHEMA ${schema} CASCADE`);
  await pool.end();
});

const auth = betterAuth({
  baseURL: "http://localhost:3000",
  secret: "test-secret-that-is-long-enough-for-better-auth",
  database: pool,
  emailAndPassword: { enabled: true },
  logger: { disabled: true },
  plugins: [helpdesk({ agents: { resolveRoles: () => "admin" }, requireTransactions: true })],
});
await (await getMigrations(auth.options)).runMigrations();

repositoryContract("PostgreSQL", async () =>
  createBetterAuthRepository((await auth.$context).adapter as unknown as DBAdapter),
);

test("racing requests with one idempotency key create one ticket", async () => {
  const { headers } = await signUp(auth);
  const { contact } = await auth.api.createHelpdeskContact({
    body: { email: "c@example.com" },
    headers,
  });
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      auth.api.createHelpdeskTicket({
        body: { contactId: contact.id, subject: "S", body: "B", idempotencyKey: "same-key-1" },
        headers,
      }),
    ),
  );
  expect(new Set(results.map((result) => result.ticket.id)).size).toBe(1);
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM "helpdeskTicket"');
  const { items } = await auth.api.listHelpdeskTickets({ query: {}, headers });
  expect(items).toHaveLength(1);
  expect(rows[0].n).toBeGreaterThanOrEqual(1);
});

test("the migration creates the declared indexes and nothing remains to migrate", async () => {
  const { rows } = await pool.query("SELECT indexdef FROM pg_indexes WHERE schemaname = $1", [
    schema,
  ]);
  const indexes = rows.map((row) => row.indexdef as string).join("\n");
  expect(indexes).toMatch(/UNIQUE INDEX .*"helpdeskContact" .*"scopeKey", "identityKey"/);
  expect(indexes).toMatch(/"helpdeskMessage" .*"scopeKey", "conversationId", "createdAt"/);
  const pending = await getMigrations(auth.options);
  expect([pending.toBeCreated, pending.toBeAdded, pending.toBeAddedIndexes]).toEqual([[], [], []]);
});
