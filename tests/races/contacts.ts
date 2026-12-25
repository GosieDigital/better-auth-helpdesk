import type { HelpdeskScope } from "../../src/index.js";
import { createAuth, repositoryOf, signUp } from "../harness.js";
import {
  codeFrom,
  connect,
  databaseOptions,
  explore,
  gated,
  gatedAuth,
  type Id,
  type Outcome,
  Schedule,
} from "./schedule.js";

// Erasing, anonymizing and merging, stopped at every call to the database, against somebody who
// writes and commits. bun tests/races/contacts.ts mysql|postgres [default|serial] [case,...]
const [kind = "", ids = "default", only] = process.argv.slice(2);
if (kind !== "mysql" && kind !== "postgres") throw new Error("Which server: mysql or postgres?");
const seconds = Number(process.env.RACE_SECONDS ?? 120);

// A into B, B into C, each with a ticket and a token that 0.0.2 left there. The reply is to the
// ticket of one of them. In a merge, the source is the contact that is locked first or second.
const CASES = [
  ...["a", "b", "c"].flatMap((at) => [`erase reply ${at}`, `anonymize reply ${at}`]),
  "erase file c",
  "anonymize file c",
  ...["first", "second"].flatMap((at) => [
    `merge file ${at}`,
    `merge file-target ${at}`,
    `merge reply ${at}`,
    `merge file-with-earlier ${at}`,
  ]),
];

const server = await connect(kind);
const { query } = server;
const overrides = databaseOptions(server, ids as Id);
const options = {
  agents: { resolveRoles: () => "admin" as const },
  customers: { allowAnonymous: true, canSubmit: () => true },
};
const plain = await createAuth(options, overrides);
const store = await repositoryOf(plain);
const scope: HelpdeskScope = { type: "instance", id: "default" };
const schedule = new Schedule(server);
const writer = await gatedAuth(plain, options, overrides, (adapter) =>
  gated(adapter, schedule, "writer", (method) =>
    method === "begin" ? "write" : method === "commit" ? "commit" : null,
  ),
);
const deleter = await gatedAuth(plain, options, overrides, (adapter) =>
  gated(adapter, schedule, "deletion", (method, model, inside) => {
    if (method === "commit") return "commit";
    if (method === "begin" || model === "Outbox") return null;
    // Outside of the transaction only the list of tickets matters.
    return inside || model === "Ticket" ? `${method} ${model}` : null;
  }),
);
const { headers } = await signUp(plain);

let n = 0;
interface Person {
  id: string;
  email: string;
}
async function contact(): Promise<Person> {
  const email = `c${++n}@example.com`;
  const created = await plain.api.createHelpdeskContact({ body: { email }, headers });
  return { email, id: String(created.contact.id) };
}
const file = ({ email }: Person, api = plain.api) =>
  api.createHelpdeskCustomerTicket({ body: { email, subject: "S", body: "B" } });
const merge = (source: Person, target: Person, api = plain.api) =>
  api.mergeHelpdeskContacts({ body: { sourceId: source.id, targetId: target.id }, headers });
const ticketsOf = async ({ id }: Person) =>
  (await query(`SELECT id FROM \`helpdeskTicket\` WHERE \`contactId\` = '${id}'`)).map((row) =>
    String(row.id),
  );
const reply = async (ticketId: string) => {
  const [conversation] = await query(
    `SELECT id FROM \`helpdeskConversation\` WHERE \`ticketId\` = '${ticketId}'`,
  );
  return () =>
    writer.api.sendHelpdeskMessage({
      body: { conversationId: String(conversation?.id), body: "Late" },
      headers,
    });
};
const count = async (sql: string) => Number((await query(sql))[0]?.c);

async function run(name: string, choice: number[]): Promise<Outcome> {
  const [operation, write = "", at = ""] = name.split(" ");
  const [a, b, c] = [await contact(), await contact(), await contact()];
  let work: () => Promise<unknown>;
  let remove: () => Promise<unknown>;
  let target = c;
  if (operation === "merge") {
    const [low, high] = a.id < b.id ? [a, b] : [b, a];
    const [source, other] = at === "first" ? [low, high] : [high, low];
    target = other;
    await file(source);
    const [first = ""] = await ticketsOf(source);
    if (write === "file-with-earlier") await merge(c, source);
    work =
      write === "reply"
        ? await reply(first)
        : () => file(write === "file-target" ? target : source, writer.api);
    remove = () => merge(source, target, deleter.api);
  } else {
    const tickets: Record<string, string> = {};
    for (const [key, person] of Object.entries({ a, b, c })) {
      await file(person);
      tickets[key] = (await ticketsOf(person))[0] ?? "";
    }
    await merge(a, b);
    await merge(b, c);
    for (const [key, { id: contactId }] of Object.entries({ a, b })) {
      const ticketId = tickets[key] ?? "";
      await query(
        `UPDATE \`helpdeskTicket\` SET \`contactId\` = '${contactId}' WHERE id = '${ticketId}'`,
      );
      const tokenHash = crypto.randomUUID();
      const expiresAt = new Date(Date.now() + 1e7);
      await store.accessTokens.create(scope, { tokenHash, ticketId, contactId, expiresAt });
    }
    work = write === "reply" ? await reply(tickets[at] ?? "") : () => file(c, writer.api);
    const mode = operation as "erase" | "anonymize";
    remove = () => deleter.api.deleteHelpdeskContact({ body: { contactId: c.id, mode }, headers });
  }

  const out = { writer: "", deletion: "" };
  const told = (who: keyof typeof out, request: () => Promise<unknown>) => async () => {
    out[who] = await request().then(() => "ok", codeFrom);
  };
  const widths = await schedule.run(
    { writer: told("writer", work), deletion: told("deletion", remove) },
    choice,
  );

  const wrong: string[] = [];
  const orphans = async (what: string, sql: string) => {
    if ((await count(`SELECT COUNT(*) AS c FROM ${sql}`)) > 0) wrong.push(what);
  };
  await orphans(
    "a ticket without a contact",
    "`helpdeskTicket` t LEFT JOIN `helpdeskContact` x ON x.id = t.`contactId` WHERE x.id IS NULL",
  );
  if (operation !== "anonymize") {
    await orphans(
      "a ticket with a merged contact",
      "`helpdeskTicket` t JOIN `helpdeskContact` x ON x.id = t.`contactId` WHERE x.`mergedIntoId` IS NOT NULL",
    );
  }
  await orphans(
    "a conversation without its ticket",
    "`helpdeskConversation` t LEFT JOIN `helpdeskTicket` x ON x.id = t.`ticketId` WHERE x.id IS NULL",
  );
  await orphans(
    "a message without its conversation",
    "`helpdeskMessage` t LEFT JOIN `helpdeskConversation` x ON x.id = t.`conversationId` WHERE x.id IS NULL",
  );
  await orphans(
    "a token that should have ended",
    "`helpdeskAccessToken` t LEFT JOIN `helpdeskContact` x ON x.id = t.`contactId` LEFT JOIN `helpdeskTicket` k ON k.id = t.`ticketId` WHERE x.id IS NULL OR k.id IS NULL OR x.`mergedIntoId` IS NOT NULL OR x.`deletedAt` IS NOT NULL",
  );
  if (operation === "erase") {
    const all = [a, b, c].map(({ id }) => `'${id}'`).join();
    await orphans("a contact that was erased", `\`helpdeskContact\` WHERE id IN (${all})`);
  }
  if (operation === "merge") {
    const { trace } = schedule;
    const before = trace.indexOf("writer:commit") < trace.indexOf("deletion:commit");
    const found = (await ticketsOf(target)).length;
    // Filed for the source after the merge: a visitor becomes a new contact, not the target.
    const expected = write === "reply" ? 1 : write === "file-target" || before ? 2 : 1;
    if (out.writer === "ok" && found !== expected) wrong.push(`${found} tickets, not ${expected}`);
  }
  if (out.deletion !== "ok") wrong.push(`the deletion failed: ${out.deletion}`);

  for (const table of ["AccessToken", "Message", "Conversation", "Ticket", "Outbox", "Contact"]) {
    await query(`DELETE FROM \`helpdesk${table}\``);
  }
  return {
    widths,
    wrong,
    trace: schedule.trace.join(", "),
    result: `${out.writer} / ${out.deletion}`,
  };
}

console.log(`${server.name}, ${ids} ids`);
for (const name of only ? only.split(",") : CASES) {
  await explore(name, (choice) => run(name, choice), seconds);
}
await server.close();
process.exit();
