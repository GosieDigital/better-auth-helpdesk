// Runs the packed package without TypeScript, on Node.js or Bun.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { helpdesk } from "@gosiedigital/better-auth-helpdesk";
import { helpdeskClient } from "@gosiedigital/better-auth-helpdesk/client";
import { betterAuth } from "better-auth";
import { createAuthClient } from "better-auth/client";
import { getMigrations } from "better-auth/db/migration";

const baseURL = "http://localhost:3000";
const received = [];
const auth = betterAuth({
  baseURL,
  secret: "test-secret-that-is-long-enough-for-better-auth",
  database: new DatabaseSync(":memory:"),
  plugins: [
    helpdesk({
      agents: { userIds: ["nobody"] },
      customers: { allowAnonymous: true },
      hooks: { afterTicketCreate: (event) => void received.push(event.type) },
    }),
  ],
});
await (await getMigrations(auth.options)).runMigrations();

let token = null;
const client = createAuthClient({
  baseURL,
  plugins: [helpdeskClient({ customerToken: () => token })],
  fetchOptions: { customFetchImpl: (url, init) => auth.handler(new Request(url, init)) },
});
const created = await client.helpdesk.customer.ticket.create({
  email: "visitor@example.com",
  subject: "Hello from the package",
  body: "It works",
});
assert.equal(created.error, null);
token = created.data.accessToken;
const { data } = await client.helpdesk.customer.ticket.get({
  query: { ticketId: created.data.ticket.id },
});
assert.equal(data.subject, "Hello from the package");
assert.equal(data.number, 1);
assert.deepEqual(await auth.api.numberHelpdeskTickets(), { numbered: 0, done: true });
assert.deepEqual(received, ["ticket.created"]);
const runtime = process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.version}`;
console.log(`${runtime}: packed package works`);
