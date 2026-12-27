import type { HelpdeskScope } from "../../src/index.js";
import { createAuth, createdTwice, repositoryOf, signUp } from "../harness.js";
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
// "answer" is a reply of the contact itself. "erase-late" knows none of the tickets, as if all had been filed right after it had looked. "own" is the contact's
// account, which gets another address. "merge" merges somebody into the contact, "away" merges the
// contact into somebody. "erase-mixed" knows every ticket but the one that somebody writes to, and
// "forget" deletes an agent to whom that one and a known one are assigned. "two" are two visitors,
// and "many" has 110 more merged contacts. These have thousands of orders, so there the erasure
// stops only at its locks and other changes, its first read and its commit.
const CASES = [
  ...["a", "b", "c"].flatMap((at) => [`erase reply ${at}`, `anonymize reply ${at}`]),
  "erase file c",
  "anonymize file c",
  ...[
    ...["reply a", "reply b", "reply c", "answer c", "conversation c", "file c", "two c"],
    ...["token c", "address c", "own c", "merge c", "away c", "erase c", "many c"],
  ].map((write) => `erase-late ${write}`),
  ...["reply a", "reply c", "answer c", "conversation c", "forget a", "forget c"].map(
    (write) => `erase-mixed ${write}`,
  ),
  ...["first", "second"].flatMap((at) => [
    `merge file ${at}`,
    `merge file-target ${at}`,
    `merge reply ${at}`,
    `merge file-with-earlier ${at}`,
  ]),
];

/** What the other one is told if the contact is gone already. */
const TOO_LATE: Record<string, string[]> = {
  reply: ["CONVERSATION_NOT_FOUND"],
  answer: ["CONVERSATION_NOT_FOUND", "HELPDESK_UNAUTHORIZED"],
  conversation: ["TICKET_NOT_FOUND"],
  token: ["CONTACT_NOT_FOUND", "TICKET_NOT_FOUND"],
  address: ["CONTACT_CONFLICT"],
  merge: ["CONTACT_CONFLICT"],
  away: ["CONTACT_CONFLICT"],
  many: ["CONVERSATION_NOT_FOUND"],
  erase: ["CONTACT_NOT_FOUND"],
};

const server = await connect(kind);
const { query } = server;
const overrides = databaseOptions(server, ids as Id);
const options = {
  agents: { resolveRoles: () => "admin" as const },
  customers: { allowAnonymous: true, canSubmit: () => true },
};
const plain = await createAuth(options, overrides);
// Better Auth creates foreign keys on PostgreSQL and none on MySQL. A host may have added them.
if (process.env.RACE_KEYS && kind === "mysql") {
  for (const [table, column, other] of [
    ["Ticket", "contactId", "Contact"],
    ["Conversation", "ticketId", "Ticket"],
    ["Conversation", "contactId", "Contact"],
    ["Message", "conversationId", "Conversation"],
    ["Message", "authorContactId", "Contact"],
    ["AccessToken", "ticketId", "Ticket"],
    ["AccessToken", "contactId", "Contact"],
  ]) {
    await query(
      `ALTER TABLE helpdesk${table} ADD FOREIGN KEY (${column}) REFERENCES helpdesk${other} (id)`,
    );
  }
}
const store = await repositoryOf(plain);
const scope: HelpdeskScope = { type: "instance", id: "default" };
const schedule = new Schedule(server);
/** Forgetting a user has no transaction, so it stops at what it does with tickets. */
let forgets = false;
const writer = await gatedAuth(plain, options, overrides, (adapter) =>
  gated(adapter, schedule, "writer", (method, model, inside) => {
    if (forgets && !inside && model === "Ticket") return `${method} ${model}`;
    return method === "begin" ? "write" : method === "commit" ? "commit" : null;
  }),
);
const second = await gatedAuth(plain, options, overrides, (adapter) =>
  gated(adapter, schedule, "second", (method) =>
    method === "begin" ? "write" : method === "commit" ? "commit" : null,
  ),
);
const step = (method: string, model: string, inside: boolean) => {
  if (method === "commit") return "commit";
  if (method === "begin" || model === "Outbox") return null;
  // Outside of the transaction only the list of tickets matters.
  return inside || model === "Ticket" ? `${method} ${model}` : null;
};
const deleter = await gatedAuth(plain, options, overrides, (adapter) =>
  gated(adapter, schedule, "deletion", step),
);
// Knows no ticket, or all but one. Others move after it has looked, and then it stops at each step.
let looked = false;
let brief = false;
let reads = 0;
/** The one ticket that the erasure does not know. Without it, none is known. */
let unknown: string | null = null;
const last = await gatedAuth(
  plain,
  options,
  overrides,
  (adapter) =>
    gated(adapter, schedule, "deletion", (method, model, inside) => {
      if (method === "begin") {
        reads = 0;
        if (!looked) {
          looked = true;
          return "has looked";
        }
      }
      if (!looked) return null;
      if (method.startsWith("find")) reads++;
      const first = method.startsWith("find") && reads === 1;
      const stop = !brief || method === "commit" || reads === 0 || first || method === "updateMany";
      return stop ? step(method, model, inside) : null;
    }),
  (own) => ({
    ...own,
    tickets: {
      ...own.tickets,
      idsByContact: async (...of) => {
        const all = (await own.tickets.idsByContact?.(...of)) ?? [];
        return unknown === null ? [] : all.filter((id) => id !== unknown);
      },
    },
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
const tokensOf = ({ id }: Person) =>
  count(`SELECT COUNT(*) AS c FROM \`helpdeskAccessToken\` WHERE \`contactId\` = '${id}'`);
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
const MANY = 110;
/** Merged contacts, each with a ticket that 0.0.2 left there. The ticket of the last one. */
async function many({ id: target }: Person): Promise<string> {
  const all = Array.from({ length: MANY }, (_, k) => `${String(k).padStart(3, "0")}-${++n}`);
  /** One row for each. With serial ids, the database gives them. */
  const insert = async (table: string, row: (key: string, k: number) => Record<string, string>) => {
    const rows = all.map((key, k) => ({
      ...(ids !== "serial" && { id: `'${table}-${key}'` }),
      scopeKey: "'instance:default'",
      createdAt: "NOW()",
      ...row(key, k),
    }));
    const columns = Object.keys(rows[0] ?? {}).map((column) => `\`${column}\``);
    const values = rows.map((one) => `(${Object.values(one).join()})`);
    await query(`INSERT INTO \`helpdesk${table}\` (${columns.join()}) VALUES ${values.join()}`);
  };
  const idsOf = async (table: string, key: string) =>
    (await query(`SELECT id FROM \`helpdesk${table}\` WHERE ${key} ORDER BY id DESC LIMIT ${MANY}`))
      .map((row) => String(row.id))
      .reverse();
  await insert("Contact", (key) => ({
    identityKey: `'merged:${key}'`,
    email: "''",
    emailVerified: "FALSE",
    version: "0",
    mergedIntoId: `'${target}'`,
    mergedAt: "NOW()",
  }));
  const contacts = await idsOf("Contact", "`identityKey` LIKE 'merged:%-%'");
  await insert("Ticket", (key, k) => ({
    contactId: `'${contacts[k]}'`,
    subject: "'S'",
    status: "'open'",
    priority: "'normal'",
    version: "1",
    dedupeKey: `'many-${key}'`,
    updatedAt: "NOW()",
  }));
  const tickets = await idsOf("Ticket", "`dedupeKey` LIKE 'many-%'");
  await insert("Conversation", (_, k) => ({
    ticketId: `'${tickets[k]}'`,
    contactId: `'${contacts[k]}'`,
    channel: "'many'",
  }));
  const conversations = await idsOf("Conversation", "`channel` = 'many'");
  await insert("Message", (key, k) => ({
    conversationId: `'${conversations[k]}'`,
    authorType: "'contact'",
    visibility: "'public'",
    body: "'B'",
    dedupeKey: `'many-${key}'`,
  }));
  return tickets.at(-1) ?? "";
}

async function run(name: string, choice: number[]): Promise<Outcome> {
  const [operation, write = "", at = ""] = name.split(" ");
  const [a, b, c] = [await contact(), await contact(), await contact()];
  const erase = operation?.startsWith("erase");
  let work: () => Promise<unknown>;
  let remove: () => Promise<unknown>;
  let target = c;
  const people = [a, b, c];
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
    const { api: other } = writer;
    const newcomer = ["merge", "away"].includes(write) ? await contact() : a;
    if (newcomer !== a) people.push(newcomer);
    const ticketId = write === "many" ? await many(c) : (tickets[at] ?? "");
    let userId = "";
    if (write === "forget") {
      const { internalAdapter } = await plain.$context;
      const user = { name: "Leaver", email: `leaver-${++n}@example.com` };
      userId = String((await internalAdapter.createUser(user as never, undefined as never)).id);
      for (const id of [ticketId, tickets.b]) {
        await query(
          `UPDATE \`helpdeskTicket\` SET \`assigneeId\` = '${userId}' WHERE id = '${id}'`,
        );
      }
    }
    if (write === "own") {
      const { internalAdapter } = await plain.$context;
      const user = { name: "Own", email: c.email };
      userId = String((await internalAdapter.createUser(user as never, undefined as never)).id);
      await query(`UPDATE \`helpdeskContact\` SET \`userId\` = '${userId}' WHERE id = '${c.id}'`);
    }
    let answer = (): Promise<unknown> => Promise.resolve();
    if (write === "answer") {
      // The contact writes, so that the message names it, and a foreign key looks for it.
      const { accessToken } = await plain.api.issueHelpdeskAccessToken({ body: { ticketId } });
      const [conversation] = await query(
        `SELECT id FROM \`helpdeskConversation\` WHERE \`ticketId\` = '${ticketId}'`,
      );
      answer = () =>
        other.sendHelpdeskCustomerMessage({
          body: { conversationId: String(conversation?.id), body: "Late" },
          headers: new Headers({ "x-helpdesk-token": accessToken }),
        });
    }
    const others: Record<string, () => Promise<unknown>> = {
      answer: () => answer(),
      reply: await reply(ticketId),
      conversation: () =>
        other.createHelpdeskConversation({ body: { ticketId, channel: "late" }, headers }),
      token: () => other.issueHelpdeskAccessToken({ body: { ticketId } }),
      address: () =>
        other.updateHelpdeskContact({
          body: { contactId: c.id, email: `new-${c.email}` },
          headers,
        }),
      many: await reply(ticketId),
      own: async () =>
        (await writer.$context).internalAdapter.updateUser(userId, { email: `new-${c.email}` }),
      forget: async () => (await writer.$context).internalAdapter.deleteUser(userId),
      merge: () => merge(newcomer, c, other),
      away: () => merge(c, newcomer, other),
      erase: () =>
        other.deleteHelpdeskContact({ body: { contactId: c.id, mode: "erase" }, headers }),
    };
    work = others[write] ?? (() => file(c, other));
    const mode = erase ? "erase" : "anonymize";
    const { api } = operation === "erase" || !erase ? deleter : last;
    unknown = operation === "erase-mixed" ? ticketId : null;
    looked = false;
    reads = 0;
    forgets = write === "forget";
    brief = ["two", "many", "forget"].includes(write);
    remove = () => api.deleteHelpdeskContact({ body: { contactId: c.id, mode }, headers });
  }

  const out = { writer: "", second: "", deletion: "" };
  const told = (who: keyof typeof out, request: () => Promise<unknown>) => async () => {
    out[who] = await request().then(
      () => "ok",
      (error) => (createdTwice(error) ? "contact created twice" : codeFrom(error)),
    );
  };
  const widths = await schedule.run(
    {
      writer: told("writer", work),
      ...(write === "two" && { second: told("second", () => file(c, second.api)) }),
      deletion: told("deletion", remove),
    },
    choice,
  );

  const wrong: string[] = [];
  // Somebody has merged another contact into it, and the hook was not asked about that one.
  // Everything stays then, also what 0.0.2 left with merged contacts.
  const { trace } = schedule;
  const committed = (who: string) => trace.includes(`${who}:commit`);
  // Or it is itself merged into somebody, and is not there any more.
  const refusal = { merge: "CONTACT_CONFLICT", away: "CONTACT_NOT_FOUND" }[write];
  const refused =
    erase &&
    refusal !== undefined &&
    out.deletion === refusal &&
    out.writer === "ok" &&
    committed("writer") &&
    !committed("deletion");
  // Of a merge or a second erasure and this one, one happens and the other one is told.
  const both = Number(out.writer === "ok") + Number(out.deletion === "ok");
  if (erase && ["merge", "away", "erase"].includes(write) && both !== 1)
    wrong.push(`${both} succeeded`);
  const orphans = async (what: string, sql: string) => {
    if ((await count(`SELECT COUNT(*) AS c FROM ${sql}`)) > 0) wrong.push(what);
  };
  await orphans(
    "a ticket without a contact",
    "`helpdeskTicket` t LEFT JOIN `helpdeskContact` x ON x.id = t.`contactId` WHERE x.id IS NULL",
  );
  // `mergedIntoId` is text, also where ids are numbers.
  await orphans(
    "a contact merged into nobody",
    "`helpdeskContact` t LEFT JOIN `helpdeskContact` x ON CONCAT(x.id, '') = t.`mergedIntoId` WHERE t.`mergedIntoId` IS NOT NULL AND x.id IS NULL",
  );
  if (operation !== "anonymize" && !refused) {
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
    "a ticket without a message",
    "`helpdeskTicket` t LEFT JOIN `helpdeskConversation` x ON x.`ticketId` = t.id LEFT JOIN `helpdeskMessage` m ON m.`conversationId` = x.id WHERE m.id IS NULL",
  );
  await orphans(
    "a message without its conversation",
    "`helpdeskMessage` t LEFT JOIN `helpdeskConversation` x ON x.id = t.`conversationId` WHERE x.id IS NULL",
  );
  if (!refused) {
    await orphans(
      "a token that should have ended",
      "`helpdeskAccessToken` t LEFT JOIN `helpdeskContact` x ON x.id = t.`contactId` LEFT JOIN `helpdeskTicket` k ON k.id = t.`ticketId` WHERE x.id IS NULL OR k.id IS NULL OR x.`mergedIntoId` IS NOT NULL OR x.`deletedAt` IS NOT NULL",
    );
  }
  if (refused) {
    const found = await count("SELECT COUNT(*) AS c FROM `helpdeskTicket`");
    const tokens = await count("SELECT COUNT(*) AS c FROM `helpdeskAccessToken`");
    const contacts = await count(
      `SELECT COUNT(*) AS c FROM \`helpdeskContact\` WHERE \`deletedAt\` IS NULL AND id IN (${people.map(({ id }) => `'${id}'`).join()})`,
    );
    // A merge takes the contact's own ticket along and ends its token.
    const left = write === "away" ? (await tokensOf(c)) + (await ticketsOf(c)).length : 0;
    if (found !== 3 || left !== 0 || contacts !== 4 || tokens !== (write === "away" ? 2 : 3))
      wrong.push(`${found} tickets, ${tokens} tokens and ${contacts} contacts, not 3, 3 and 4`);
  } else if (erase) {
    const all = [a, b, c].map(({ id }) => `'${id}'`).join();
    await orphans("a contact that was erased", `\`helpdeskContact\` WHERE id IN (${all})`);
    const [, , , newcomer] = people;
    if (newcomer) {
      const left = await count(
        `SELECT COUNT(*) AS c FROM \`helpdeskContact\` WHERE id = '${newcomer.id}' AND \`mergedIntoId\` IS NULL`,
      );
      if (left !== 1) wrong.push("a contact that nobody was asked about is gone");
    }
    // What was accepted before the erasure went with it, and what was accepted after it stays.
    const end = trace.lastIndexOf("deletion:commit");
    const kept = (["writer", "second"] as const).filter(
      (who) =>
        ["file", "two"].includes(write) &&
        out[who] === "ok" &&
        trace.lastIndexOf(`${who}:commit`) > end,
    ).length;
    const found = await count("SELECT COUNT(*) AS c FROM `helpdeskTicket`");
    if (found !== kept) wrong.push(`${found} tickets, not ${kept}`);
  }
  // MySQL may end one of two visitors who create the contact again. 0.0.3 does the same.
  const accepted = ["", "ok"];
  // Whoever began to write before the deletion had the contact must succeed. After a lost deadlock,
  // they begin once more.
  const began = trace.indexOf("writer:write");
  const late =
    began < 0 ||
    began > trace.indexOf("deletion:updateMany Contact") ||
    began !== trace.lastIndexOf("writer:write");
  if (erase && late) accepted.push(...(TOO_LATE[write] ?? []));
  if (write === "two") accepted.push("contact created twice");
  for (const who of ["writer", "second"] as const) {
    if (!accepted.includes(out[who])) wrong.push(`${who}: ${out[who]}`);
  }
  if (["erase-late", "erase-mixed"].includes(operation ?? "") && !looked)
    wrong.push("the erasure never began");
  if (operation === "merge") {
    const before = trace.indexOf("writer:commit") < trace.indexOf("deletion:commit");
    const found = (await ticketsOf(target)).length;
    // Filed for the source after the merge: a visitor becomes a new contact, not the target.
    const expected = write === "reply" ? 1 : write === "file-target" || before ? 2 : 1;
    if (out.writer === "ok" && found !== expected) wrong.push(`${found} tickets, not ${expected}`);
  }
  const gone = write === "erase" && out.writer === "ok" && out.deletion === "CONTACT_NOT_FOUND";
  if (out.deletion !== "ok" && !refused && !gone)
    wrong.push(`the deletion failed: ${out.deletion}`);

  for (const table of ["AccessToken", "Message", "Conversation", "Ticket", "Outbox", "Contact"]) {
    await query(`DELETE FROM \`helpdesk${table}\``);
  }
  return {
    widths,
    wrong,
    trace: schedule.trace.join(", "),
    result: [out.writer, ...(out.second ? [out.second] : []), out.deletion].join(" / "),
  };
}

console.log(`${server.name}, ${ids} ids`);
for (const name of only ? only.split(",") : CASES) {
  await explore(name, (choice) => run(name, choice), seconds);
}
await server.close();
process.exit();
