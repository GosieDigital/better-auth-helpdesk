import type { HelpdeskRepository } from "../../src/index.js";
import { createAuth, repositoryOf, signUp, type TestUser } from "../harness.js";

// A process that stops without a word, at the moments that matter: SIGKILL, not an exception.
// Then the two statements of docs/UPGRADING.md that find and clear what it left behind.
// bun tests/races/killed.ts mysql|postgres [no-keys]
const options = { agents: { resolveRoles: () => "admin" as const } };
const MODES = [
  "assign before-commit",
  "assign after-commit",
  "assign late",
  "reply before-commit",
  "reply after-commit",
  "reply late",
  "delete",
];
const REFERENCES = [
  ["helpdeskContact", "userId"],
  ["helpdeskTicket", "assigneeId"],
  ["helpdeskMessage", "authorUserId"],
] as const;

async function pool(kind: string, name: string) {
  if (kind === "mysql") {
    const { createPool } = await import("mysql2/promise");
    const uri = process.env.TEST_MYSQL_URL ?? "";
    return createPool({ uri, timezone: "Z", ...(name && { database: name }) });
  }
  const { Pool } = await import("pg");
  const url = new URL(process.env.TEST_POSTGRES_URL ?? "");
  if (name) url.pathname = `/${name}`;
  return new Pool({ connectionString: url.href });
}
const overrides = (database: Awaited<ReturnType<typeof pool>>) => ({
  database,
  emailAndPassword: {
    enabled: true,
    password: { hash: async (value: string) => value, verify: async () => true },
  },
});

async function child(args: string[]) {
  const [kind = "", name = "", mode = "", id = "", assigneeId = "", cookie = ""] = args;
  const own = overrides(await pool(kind, name));
  const repository = await repositoryOf(await createAuth(options, own));
  const [what, when] = mode.split(" ");
  const stop = (): Promise<never> => {
    process.stdout.write("READY\n");
    return new Promise(() => setInterval(() => {}, 1000));
  };
  const transaction: HelpdeskRepository["transaction"] = async (work) => {
    if (when === "late") {
      process.stdout.write("PAUSED\n");
      await new Promise<void>((resolve) => process.stdin.once("data", () => resolve()));
    }
    const result = await repository.transaction(async (tx) => {
      const result = await work(tx);
      if (when === "before-commit") await stop();
      return result;
    });
    if (what !== "delete") await stop();
    return result;
  };
  const auth = await createAuth(
    { ...options, repository: { ...repository, transaction, forgetUser: stop } },
    own,
  );
  const headers = new Headers({ cookie });
  if (what === "delete") await (await auth.$context).internalAdapter.deleteUser(id);
  if (what === "assign") {
    await auth.api.assignHelpdeskTicket({ body: { ticketId: id, assigneeId }, headers });
  }
  if (what === "reply") {
    await auth.api.sendHelpdeskMessage({ body: { conversationId: id, body: "R" }, headers });
  }
}

async function parent(kind: string, keys: boolean) {
  const name = `helpdesk_kill_${process.pid}`;
  const server = await pool(kind, "");
  const run = async (from: typeof server, sql: string) => {
    const result = await (from.query as (sql: string) => Promise<unknown>)(
      kind === "mysql" ? sql : sql.replaceAll("`", '"'),
    );
    return (Array.isArray(result) ? result[0] : (result as { rows: unknown }).rows) as Record<
      string,
      unknown
    >[];
  };
  await run(server, `CREATE DATABASE ${name}`);
  const database = await pool(kind, name);
  const query = (sql: string) => run(database, sql);
  const auth = await createAuth(options, overrides(database));
  if (kind === "postgres" && !keys) {
    for (const [table] of REFERENCES) {
      for (const { conname } of await query(
        `SELECT conname FROM pg_constraint WHERE contype = 'f' AND conrelid = '"${table}"'::regclass AND confrelid = '"user"'::regclass`,
      )) {
        await query(`ALTER TABLE \`${table}\` DROP CONSTRAINT \`${conname}\``);
      }
    }
  }
  const root = await signUp(auth);
  const live = await signUp(auth);
  const references = async ({ id }: TestUser) => {
    const found: string[] = [];
    for (const [table, column] of REFERENCES) {
      const rows = await query(`SELECT id FROM \`${table}\` WHERE \`${column}\` = '${id}'`);
      if (rows.length > 0) found.push(`${table}.${column}`);
    }
    return found;
  };
  for (const mode of MODES) {
    const user = await signUp(auth);
    const [what, when] = mode.split(" ");
    const { ticket, conversation } = await auth.api.ingestHelpdeskTicket({
      body: { email: `${crypto.randomUUID()}@example.com`, subject: "S", body: "B" },
    });
    const reply = ({ headers }: TestUser) =>
      auth.api.sendHelpdeskMessage({
        body: { conversationId: conversation.id, body: "R" },
        headers,
      });
    await reply(live);
    if (what === "delete") {
      await reply(user);
      await auth.api.assignHelpdeskTicket({
        body: { ticketId: ticket.id, assigneeId: user.id },
        headers: root.headers,
      });
    }
    const input = {
      assign: [ticket.id, user.id, root.headers.get("cookie")],
      reply: [conversation.id, "-", user.headers.get("cookie")],
      delete: [user.id, "-", "-"],
    }[what as "assign" | "reply" | "delete"];
    const process_ = Bun.spawn(
      ["bun", import.meta.path, "child", kind, name, mode, ...input.map(String)],
      { stdin: "pipe", stdout: "pipe", stderr: "inherit" },
    );
    const remove = async () => (await auth.$context).internalAdapter.deleteUser(user.id);
    let output = "";
    let removed = what === "delete";
    for await (const chunk of process_.stdout) {
      output += new TextDecoder().decode(chunk);
      if (output.includes("PAUSED") && !removed) {
        removed = true;
        await remove();
        process_.stdin.write("go\n");
        process_.stdin.flush();
      }
      if (output.includes("READY")) break;
    }
    process_.kill("SIGKILL");
    await process_.exited;
    if (process_.signalCode !== "SIGKILL") throw new Error(`${mode}: it had ended before`);
    if (!removed) await remove();

    const left = await references(user);
    // Without foreign keys only: written after the deletion had looked, or nobody looked at all.
    const expected = {
      "assign late": ["helpdeskTicket.assigneeId"],
      "reply late": ["helpdeskMessage.authorUserId"],
      delete: ["helpdeskTicket.assigneeId", "helpdeskMessage.authorUserId"],
    }[mode];
    const wanted = keys ? [] : (expected ?? []);
    const others = String(await references(live));
    for (const [table, column] of REFERENCES) {
      for (const { id } of await query(
        `SELECT DISTINCT t.\`${column}\` AS id FROM \`${table}\` t LEFT JOIN \`user\` u ON u.id = t.\`${column}\` WHERE t.\`${column}\` IS NOT NULL AND u.id IS NULL`,
      )) {
        await query(`UPDATE \`${table}\` SET \`${column}\` = NULL WHERE \`${column}\` = '${id}'`);
      }
    }
    const right =
      String(left) === String(wanted) &&
      (await references(user)).length === 0 &&
      String(await references(live)) === others;
    if (!right) process.exitCode = 1;
    console.log(
      `${right ? "as expected" : "WRONG"}: ${what} ${when ?? ""}: left behind ${left.join(", ") || "nothing"}`,
    );
  }
  await database.end();
  await run(server, `DROP DATABASE ${name}`);
  await server.end();
}

const [first = "", ...rest] = process.argv.slice(2);
if (first === "child") {
  await child(rest);
  process.exit(3);
}
if (first !== "mysql" && first !== "postgres") throw new Error("Which: mysql or postgres?");
// Better Auth creates none on MySQL.
const keys = first === "postgres" && rest[0] !== "no-keys";
console.log(`${first}, ${keys ? "with" : "without"} foreign keys to the account`);
await parent(first, keys);
process.exit();
