import { compileRoles, DEFAULT_ROLES } from "../src/core/permissions.js";
import { toScopeKey } from "../src/core/scope.js";
import { createAuth, repositoryOf, signUp } from "../tests/harness.js";

// Baselines for the hot paths. Compare runs on the same machine only.

const roles = compileRoles(DEFAULT_ROLES);
const auth = await createAuth({ agents: { resolveRoles: () => "admin" } });
const hooked = await createAuth({
  agents: { resolveRoles: () => "admin" },
  hooks: { beforeTicketUpdate: () => {}, afterTicketUpdate: () => {} },
});

async function seed(on: typeof auth) {
  const { headers } = await signUp(on);
  const { contact } = await on.api.createHelpdeskContact({
    body: { email: "c@example.com" },
    headers,
  });
  const { ticket } = await on.api.createHelpdeskTicket({
    body: { contactId: contact.id, subject: "S", body: "B" },
    headers,
  });
  return { headers, ticketId: ticket.id };
}
const plain = await seed(auth);
const withHooks = await seed(hooked);
const restricted = await createAuth({
  agents: {
    resolveRoles: ({ user }) => (user.email === "narrow@example.com" ? "restricted" : "admin"),
  },
});
const mine = await seed(restricted);
const { id: assigneeId, headers: narrow } = await signUp(restricted, "narrow@example.com");
await restricted.api.assignHelpdeskTicket({
  body: { ticketId: mine.ticketId, assigneeId },
  headers: mine.headers,
});
const { adapter } = await auth.$context;
const repository = await repositoryOf(auth);
const scope = { type: "instance", id: "default" } as const;
let n = 0;

const cases: [string, () => unknown][] = [
  ["scope key", () => toScopeKey(scope)],
  ["permission check, one role", () => roles.permissionsFor(["agent"]).has("ticket:read")],
  [
    "permission check, two roles",
    () => roles.permissionsFor(["agent", "viewer"]).has("ticket:read"),
  ],
  [
    "find ticket: bare adapter",
    () =>
      adapter.findOne({
        model: "helpdeskTicket",
        where: [
          { field: "scopeKey", value: "instance:default" },
          { field: "id", value: plain.ticketId },
        ],
      }),
  ],
  ["find ticket: repository", () => repository.tickets.findById(scope, plain.ticketId)],
  ["getSession (reference)", () => auth.api.getSession({ headers: plain.headers })],
  [
    "get ticket: whole endpoint",
    () =>
      auth.api.getHelpdeskTicket({
        query: { ticketId: plain.ticketId },
        headers: plain.headers,
      }),
  ],
  ["list one ticket: full agent", () => auth.api.listHelpdeskTickets({ headers: plain.headers })],
  [
    "list one ticket: restricted agent",
    () => restricted.api.listHelpdeskTickets({ headers: narrow }),
  ],
  [
    "update ticket: no hooks",
    () =>
      auth.api.updateHelpdeskTicket({
        body: { ticketId: plain.ticketId, subject: `s${n++}` },
        headers: plain.headers,
      }),
  ],
  [
    "update ticket: before and after hook",
    () =>
      hooked.api.updateHelpdeskTicket({
        body: { ticketId: withHooks.ticketId, subject: `s${n++}` },
        headers: withHooks.headers,
      }),
  ],
  // Last, because the table grows.
  [
    "file ticket: with contact lock and number",
    () =>
      auth.api.ingestHelpdeskTicket({
        body: { email: "c@example.com", subject: "S", body: "B" },
      }),
  ],
];

console.log(`Bun ${Bun.version}, ${process.platform} ${process.arch}, in-memory SQLite`);
for (const [name, run] of cases) {
  const samples: number[] = [];
  let batch = 1;
  // Grow the batch until one sample is long enough for the clock to resolve.
  for (;;) {
    const start = Bun.nanoseconds();
    for (let i = 0; i < batch; i++) await run();
    if (Bun.nanoseconds() - start > 5e6) break;
    batch *= 2;
  }
  for (let sample = 0; sample < 50; sample++) {
    const start = Bun.nanoseconds();
    for (let i = 0; i < batch; i++) await run();
    samples.push((Bun.nanoseconds() - start) / batch / 1000);
  }
  samples.sort((a, b) => a - b);
  const at = (q: number) => (samples[Math.floor(samples.length * q)] ?? 0).toFixed(3);
  console.log(
    `${name.padEnd(42)} median ${at(0.5).padStart(9)} us   p90 ${at(0.9).padStart(9)} us`,
  );
}
