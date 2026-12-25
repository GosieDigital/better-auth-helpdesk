import { getMigrations } from "better-auth/db/migration";
import { DEFAULT_ROLES, type HelpdeskOptions } from "../../src/index.js";
import { createAuth, signUp, type TestAuth } from "../harness.js";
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

// An account is deleted while it replies or files a ticket, once or twice with the same key,
// stopped before the write, the commit, every look for the key and every look for the account.
// bun tests/races/accounts.ts mysql|postgres [default|serial] [keys|no-keys] [case,...]
const [kind = "", ids = "default", keys = "keys", only] = process.argv.slice(2);
if (kind !== "mysql" && kind !== "postgres") throw new Error("Which server: mysql or postgres?");
const seconds = Number(process.env.RACE_SECONDS ?? 300);
const CASES = ["reply", "file"].flatMap((what) => [
  ...["admin", "restricted", "both"].flatMap((role) => [`${what} ${role}`, `${what} ${role} key`]),
  `${what} admin key twice`,
  `${what} restricted key twice`,
]);
const REFERENCES = [
  ["Contact", "userId"],
  ["Ticket", "assigneeId"],
  ["Message", "authorUserId"],
] as const;

const server = await connect(kind);
const { query } = server;
const overrides = databaseOptions(server, ids as Id);
const options: HelpdeskOptions = {
  roles: {
    ...DEFAULT_ROLES,
    both: [...(DEFAULT_ROLES.restricted ?? []), "ticket:read-unassigned"],
  },
  agents: { resolveRoles: ({ user }) => user.email.split("-")[0] ?? "" },
};
const plain = await createAuth(options, overrides);
// Better Auth creates foreign keys on PostgreSQL and none on MySQL. Hosts may do the opposite.
for (const [table, column] of REFERENCES) {
  if (kind === "mysql" && keys === "keys") {
    await query(
      `ALTER TABLE helpdesk${table} ADD FOREIGN KEY (${column}) REFERENCES user (id) ON DELETE SET NULL`,
    );
  }
  if (kind === "postgres" && keys !== "keys") {
    const found = await query(
      `SELECT conname FROM pg_constraint WHERE contype = 'f' AND conrelid = '"helpdesk${table}"'::regclass AND confrelid = '"user"'::regclass`,
    );
    if (found.length !== 1) throw new Error(`${found.length} keys on ${table}`);
    await query(`ALTER TABLE \`helpdesk${table}\` DROP CONSTRAINT \`${found[0]?.conname}\``);
  }
}
const { toBeCreated, toBeAdded, toBeAddedIndexes } = await getMigrations(plain.options);
if (toBeCreated.length + toBeAdded.length + toBeAddedIndexes.length > 0) {
  throw new Error("Better Auth's migration would change these tables");
}

const schedule = new Schedule(server);
let table = "Message";
const deleter = await gatedAuth(plain, options, overrides, (adapter) =>
  gated(adapter, schedule, "deletion", (method, model) => {
    if (model !== table) return null;
    return method === "findMany" ? "look" : method === "updateMany" ? "clear" : null;
  }),
);
/** An instance that also stops before it looks for the key or for the account. */
async function writing(name: string): Promise<TestAuth> {
  const auth = await gatedAuth(
    plain,
    options,
    overrides,
    (adapter) =>
      gated(adapter, schedule, name, (method) =>
        method === "begin" ? "write" : method === "commit" ? "commit" : null,
      ),
    (repository) => ({
      ...repository,
      tickets: {
        ...repository.tickets,
        findByDedupeKey: async (...input) => {
          // Of two, the first look of each finds nothing in any order.
          if (!schedule.has("second") || schedule.trace.includes(`${name}:write`)) {
            await schedule.step(name, "find");
          }
          return repository.tickets.findByDedupeKey(...input);
        },
      },
    }),
  );
  const { adapter } = await auth.$context;
  const findOne = adapter.findOne.bind(adapter);
  adapter.findOne = async (input) => {
    // Not the session that every request begins with.
    if (input.model === "user" && schedule.trace.some((at) => at.startsWith(`${name}:`))) {
      await schedule.step(name, "check");
    }
    return findOne(input);
  };
  return auth;
}
const writers: Record<string, TestAuth> = {
  first: await writing("first"),
  second: await writing("second"),
};
const root = await signUp(plain, "admin-root@example.com");

interface Answer {
  id: string;
  author: string | null;
  assignee: string | null;
}
let n = 0;
async function run(name: string, choice: number[]): Promise<Outcome> {
  const [what, role = "", key, twice] = name.split(" ");
  const file = what === "file";
  table = file ? "Ticket" : "Message";
  const leaver = await signUp(plain, `${role}-${++n}@example.com`);
  const { ticket, conversation } = await plain.api.ingestHelpdeskTicket({
    body: { email: `v${n}@example.com`, subject: "S", body: "B" },
  });
  const { headers } = leaver;
  // Whoever may only see their own tickets needs one to know the contact.
  if (!file || role !== "admin") {
    await plain.api.assignHelpdeskTicket({
      body: { ticketId: ticket.id, assigneeId: leaver.id },
      headers: root.headers,
    });
  }
  const once = key ? { idempotencyKey: "the-same-key" } : {};
  const request = async ({ api }: TestAuth): Promise<Answer> => {
    if (file) {
      const body = { contactId: ticket.contactId, subject: "Late", body: "Late", ...once };
      const { ticket: filed } = await api.createHelpdeskTicket({ body, headers });
      return { id: String(filed.id), author: null, assignee: filed.assigneeId };
    }
    const body = { conversationId: conversation.id, body: "Late", ...once };
    const { message, ticket: of } = await api.sendHelpdeskMessage({ body, headers });
    return { id: String(message.id), author: message.authorUserId, assignee: of.assigneeId };
  };

  const names = twice ? ["first", "second"] : ["first"];
  const answers = new Map<string, Answer | string>();
  const requests: Record<string, () => Promise<unknown>> = {};
  for (const name of names) {
    requests[name] = async () => {
      answers.set(name, await request(writers[name] as TestAuth).catch(codeFrom));
    };
  }
  requests.deletion = async () => {
    await schedule.step("deletion", "delete");
    await (await deleter.$context).internalAdapter.deleteUser(leaver.id);
  };
  const widths = await schedule.run(requests, choice);
  const { trace } = schedule;

  const wrong: string[] = [];
  const stored = (
    await query(
      file
        ? `SELECT id FROM \`helpdeskTicket\` WHERE subject = 'Late' AND \`contactId\` = '${ticket.contactId}'`
        : `SELECT id FROM \`helpdeskMessage\` WHERE body = 'Late' AND \`conversationId\` = '${conversation.id}'`,
    )
  ).map(({ id }) => String(id));
  for (const [table, column] of REFERENCES) {
    const left = await query(
      `SELECT id FROM \`helpdesk${table}\` WHERE \`${column}\` = '${leaver.id}'`,
    );
    if (left.length > 0) wrong.push(`the deleted account is still in ${table}.${column}`);
  }
  // The account is gone from here on: when its deletion waited, from when that went on.
  let gone = trace.indexOf("deletion:delete");
  if (trace[gone + 1] === "deletion waits") {
    gone = trace.findIndex((at, index) => index > gone + 1 && at.startsWith("deletion:"));
  }
  const accepted = [...answers].filter(([, answer]) => typeof answer !== "string");
  if (stored.length > (key ? 1 : names.length)) wrong.push("stored twice");
  if (key ? stored.length > 0 !== accepted.length > 0 : stored.length !== accepted.length) {
    wrong.push("the answers do not say what is stored");
  }
  for (const name of names) {
    const answer = answers.get(name);
    const commit = trace.indexOf(`${name}:commit`);
    const find = trace.lastIndexOf(`${name}:find`);
    const checked = trace.lastIndexOf(`${name}:check`);
    if (typeof answer === "string") {
      if (commit >= 0 && checked > commit && find < commit) {
        wrong.push("stored, and an error as the answer");
      }
      continue;
    }
    if (!answer) continue;
    if (!stored.includes(answer.id)) wrong.push("an answer with something else");
    if (checked > gone && (answer.author || answer.assignee === leaver.id)) {
      wrong.push("the answer names the deleted account");
    }
    // Whoever only repeats must still exist when it looks.
    const repeated = find >= 0 && !trace.slice(find).includes(`${name}:commit`);
    if (repeated && trace.indexOf(`${name}:check`, find) > gone) {
      wrong.push("a deleted account read what is stored");
    }
  }
  const result = names.map((name) => {
    const answer = answers.get(name);
    if (typeof answer !== "object") return answer;
    return `ok, ${(file ? answer.assignee : answer.author) ? "with" : "without"} the account`;
  });
  return { widths, wrong, trace: trace.join(", "), result: result.join(" + ") };
}

console.log(`${server.name}, ${ids} ids, ${keys}`);
for (const name of only ? only.split(",") : CASES) {
  await explore(name, (choice) => run(name, choice), seconds);
}
await server.close();
process.exit();
