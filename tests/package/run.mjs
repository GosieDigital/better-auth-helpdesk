// Runs the packed package on Node.js, without Bun or TypeScript.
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
  subject: "Hello from Node",
  body: "It works",
});
assert.equal(created.error, null);
token = created.data.accessToken;
const { data } = await client.helpdesk.customer.ticket.get({
  query: { ticketId: created.data.ticket.id },
});
assert.equal(data.subject, "Hello from Node");
assert.deepEqual(received, ["ticket.created"]);
console.log(`Node ${process.version}: packed package works`);
