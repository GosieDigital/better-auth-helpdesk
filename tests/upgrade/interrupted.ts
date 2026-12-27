import { Database } from "bun:sqlite";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { getMigrations } from "better-auth/db/migration";
import type { TestAuth } from "../harness.js";
import { multiTenant, NEW_INDEXES, singleTenant, type Version } from "./options.js";

// A migration from the published version stops in the middle, in two ways that behave differently:
// a statement fails, and the process is killed. Then the steps of docs/UPGRADING.md. Run by
// scripts/upgrade.sh, after the ORMs have generated their files.
type Kind = "postgres" | "mysql";
type How = "a statement fails" | "the process is killed";
const generated = "tests/upgrade/generated";
/** The index in whose way something is. Not the first, so that some exist by then. */
const BLOCKED = "helpdeskMessage_authorUserId_idx";

interface Server {
  url: string;
  query(sql: string): Promise<Record<string, unknown>[]>;
  /** Keeps `CREATE INDEX` on the table waiting until the result is called. */
  block(table: string): Promise<() => Promise<void>>;
  /** Whether a statement of a migration waits, and whether one is running at all. */
  waiting(): Promise<boolean>;
  indexes(): Promise<string[]>;
  close(): Promise<void>;
}
async function open(kind: Kind, name: string): Promise<Server> {
  const base =
    (kind === "mysql" ? process.env.TEST_MYSQL_URL : process.env.TEST_POSTGRES_URL) ?? "";
  const url = new URL(base);
  url.pathname = `/${name}`;
  if (kind === "mysql") {
    const { createPool } = await import("mysql2/promise");
    const server = createPool({ uri: base });
    await server.query(`CREATE DATABASE ${name}`);
    const pool = createPool({ uri: url.href });
    const query = async (sql: string) => (await pool.query(sql))[0] as Record<string, unknown>[];
    return {
      url: url.href,
      query,
      async block(table) {
        const connection = await pool.getConnection();
        await connection.query("START TRANSACTION");
        await connection.query(`SELECT COUNT(*) FROM \`${table}\``);
        return async () => {
          await connection.query("ROLLBACK");
          connection.release();
        };
      },
      waiting: async () =>
        (
          await query(
            `SELECT 1 FROM information_schema.processlist WHERE db = '${name}' AND state LIKE 'Waiting for table metadata lock%'`,
          )
        ).length > 0,
      indexes: async () =>
        (
          await query(
            `SELECT DISTINCT index_name AS name FROM information_schema.statistics WHERE table_schema = '${name}'`,
          )
        ).map((row) => String(row.name)),
      async close() {
        await pool.end();
        await server.query(`DROP DATABASE ${name}`);
        await server.end();
      },
    };
  }
  const { Pool } = await import("pg");
  const server = new Pool({ connectionString: base });
  await server.query(`CREATE DATABASE ${name}`);
  const pool = new Pool({ connectionString: url.href });
  pool.on("error", () => {});
  return {
    url: url.href,
    query: async (sql) => (await pool.query(sql)).rows,
    async block(table) {
      const connection = await pool.connect();
      await connection.query("BEGIN");
      await connection.query(`LOCK TABLE "${table}" IN ROW EXCLUSIVE MODE`);
      return async () => {
        await connection.query("ROLLBACK");
        connection.release();
      };
    },
    waiting: async () =>
      (
        await server.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'",
          [name],
        )
      ).rows.length > 0,
    indexes: async () =>
      (
        await pool.query("SELECT indexname AS name FROM pg_indexes WHERE schemaname = 'public'")
      ).rows.map((row) => row.name),
    async close() {
      await pool.end();
      await server.query(`DROP DATABASE ${name} WITH (FORCE)`);
      await server.end();
    },
  };
}
const until = async (what: string, reached: () => Promise<boolean> | boolean) => {
  const end = Date.now() + 60_000;
  while (!(await reached())) {
    if (Date.now() > end) throw new Error(`Never happened: ${what}`);
    await Bun.sleep(50);
  }
};
const present = async (server: Pick<Server, "indexes">) => {
  const all = await server.indexes();
  return NEW_INDEXES.filter((name) => all.includes(name)).length;
};

type Connect = (version: Version) => Promise<BetterAuthOptions["database"]>;
/** A visitor files a ticket. */
async function files(version: Version, connect: Connect, transactions = true) {
  const auth = betterAuth(
    singleTenant(version, await connect(version), transactions),
  ) as unknown as TestAuth;
  const { ticket } = await auth.api.ingestHelpdeskTicket({
    body: { email: `${crypto.randomUUID()}@example.com`, subject: "S", body: "B" },
  });
  return String(ticket.id);
}

interface Path {
  name: string;
  kind: Kind;
  connect(url: string): Connect;
  table: string;
  column: string;
  /** Up to the published version, or everything. False if the tool gave up. */
  command(url: string, version: Version): string[];
  /** What a person does after the tool refuses to go on. */
  byHand?(url: string, server: Server): Promise<void>;
}
const run = async (command: string[], env: Record<string, string> = {}) => {
  const child = Bun.spawn(command, {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  const output = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { ok: (await child.exited) === 0, output: output.join("\n") };
};
const must = async (command: string[]) => {
  const { ok, output } = await run(command);
  if (!ok) throw new Error(`${command.join(" ")}\n${output}`);
  return output;
};

const native = (kind: Kind): Path => ({
  name: `Better Auth, ${kind}`,
  kind,
  connect: (url) => () => pool(kind, url),
  table: "helpdeskMessage",
  column: "authorUserId",
  command: (url, version) => ["bun", import.meta.path, "migrate", kind, url, version],
});
async function pool(kind: Kind, uri: string) {
  if (kind === "mysql") {
    return (await import("mysql2/promise")).createPool({ uri, timezone: "Z", connectionLimit: 2 });
  }
  const own = new (await import("pg")).Pool({ connectionString: uri, max: 2 });
  // Its database is dropped at the end.
  own.on("error", () => {});
  return own;
}

const migrations = (kind: Kind) => `${generated}/drizzle-${kind === "mysql" ? "mysql" : "pg"}`;
const drizzle = (kind: Kind): Path => {
  const all = migrations(kind);
  // The same folder as it was before the update.
  const old = `${all}-published`;
  cpSync(all, old, { recursive: true });
  const journal = `${old}/meta/_journal.json`;
  const content = JSON.parse(readFileSync(journal, "utf8"));
  content.entries = content.entries.slice(0, 1);
  writeFileSync(journal, JSON.stringify(content));
  const config = (url: string, folder: string) => {
    const file = `${generated}/${kind}-${new URL(url).pathname.slice(1)}.config.ts`;
    const dialect = kind === "mysql" ? "mysql" : "postgresql";
    writeFileSync(
      file,
      `export default { dialect: "${dialect}", out: "${folder}", dbCredentials: { url: "${url}" } };`,
    );
    return file;
  };
  const command = (url: string, version: Version) => {
    const folder = version === "current" ? all : old;
    return ["bunx", "drizzle-kit", "migrate", "--config", config(url, folder)];
  };
  return {
    name: `Drizzle, ${kind}`,
    kind,
    connect: (url) => async (version) => {
      const schema = await import(`./generated/${version}-${kind === "mysql" ? "mysql" : "pg"}.ts`);
      const client = await pool(kind, url);
      const { drizzle } = await import(
        kind === "mysql" ? "drizzle-orm/mysql2" : "drizzle-orm/node-postgres"
      );
      return drizzleAdapter(drizzle(client, { schema, mode: "default" }), {
        provider: kind === "mysql" ? "mysql" : "pg",
        schema,
        transaction: true,
      });
    },
    table: "helpdesk_message",
    column: "author_user_id",
    command,
    ...(kind === "mysql" && {
      async byHand(url, server) {
        const name = readdirSync(all).find((file) => file.endsWith("current.sql"));
        const file = `${all}/${name}`;
        const original = readFileSync(file, "utf8");
        const there = await server.indexes();
        const missing = original
          .split("--> statement-breakpoint")
          .filter((sql) => !there.includes(sql.match(/CREATE INDEX `(\w+)`/)?.[1] ?? ""));
        writeFileSync(file, missing.join("--> statement-breakpoint"));
        await must(command(url, "current"));
        writeFileSync(file, original);
      },
    }),
  };
};

const prisma = (): Path => {
  // The history of a project that has always used `prisma migrate`.
  const folder = (version: Version) => `${generated}/prisma-history-${version}`;
  const steps: [string, Version][] = [
    ["0_init", "published"],
    ["1_helpdesk", "current"],
  ];
  for (const version of ["published", "current"] as const) {
    for (const [step, from] of version === "current" ? steps : steps.slice(0, 1)) {
      cpSync(`${generated}/prisma-${from}/step.sql`, `${folder(version)}/${step}/migration.sql`);
    }
    writeFileSync(`${folder(version)}/migration_lock.toml`, 'provider = "postgresql"\n');
  }
  const schema = `${generated}/prisma-current/schema.prisma`;
  const config = (url: string, version: Version) => {
    const file = `${generated}/prisma-${new URL(url).pathname.slice(1)}.config.ts`;
    writeFileSync(
      file,
      `export default { schema: "${process.cwd()}/${schema}", migrations: { path: "${process.cwd()}/${folder(version)}" }, datasource: { url: "${url}" } };`,
    );
    return ["--config", file];
  };
  const command = (url: string, version: Version) => [
    ...["bunx", "prisma", "migrate", "deploy"],
    ...config(url, version),
  ];
  return {
    name: "Prisma, postgres",
    kind: "postgres",
    connect: (url) => async (version) => {
      const { PrismaClient } = await import(`./generated/prisma-${version}/client/client.ts`);
      const { PrismaPg } = await import("@prisma/adapter-pg");
      const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
      return prismaAdapter(client, { provider: "postgresql", transaction: true });
    },
    table: "helpdeskMessage",
    column: "authorUserId",
    command,
    async byHand(url) {
      const own = config(url, "current");
      const rest = `${generated}/rest.sql`;
      const diff = ["bunx", "prisma", "migrate", "diff", "--from-config-datasource"];
      await must([...diff, "--to-schema", schema, "--script", "--output", rest, ...own]);
      if (/^(?!CREATE INDEX|--|\s*$)/m.test(readFileSync(rest, "utf8"))) {
        throw new Error("The difference has more than indexes");
      }
      await must(["bunx", "prisma", "db", "execute", "--file", rest, ...own]);
      await must(["bunx", "prisma", "migrate", "resolve", "--applied", "1_helpdesk", ...own]);
    },
  };
};

let failed = false;
async function interrupt(path: Path, how: How) {
  const name = `interrupted_${process.pid}_${Date.now()}`;
  const server = await open(path.kind, name);
  const { url } = server;
  const connect = path.connect(url);
  const migrate = (version: Version) => path.command(url, version);
  const quote = (word: string) => (path.kind === "mysql" ? `\`${word}\`` : `"${word}"`);
  const count = async () =>
    Number((await server.query(`SELECT COUNT(*) AS n FROM ${quote(path.table)}`))[0]?.n);
  await must(migrate("published"));
  await files("published", connect);
  if ((await present(server)) !== 0) throw new Error("Some indexes exist already");

  let clear: () => Promise<unknown> = async () => {};
  if (how === "a statement fails") {
    if (path.name.startsWith("Better")) {
      // It skips an index that exists. So its connection gives up on a lock after a second.
      const release = await server.block(path.table);
      const { ok } = await run(migrate("current"), { GIVE_UP: "1" });
      if (ok) throw new Error("It did not fail");
      await release();
    } else {
      const cause = `INDEX ${quote(BLOCKED)} ON ${quote(path.table)}`;
      await server.query(`CREATE ${cause} (${quote(path.column)})`);
      const { ok } = await run(migrate("current"));
      if (ok) throw new Error("It did not fail");
      // On MySQL it serves the foreign key by now, and cannot go. It is what we want, so it stays.
      if (path.kind !== "mysql") clear = () => server.query(`DROP INDEX ${quote(BLOCKED)}`);
    }
  } else {
    const release = await server.block(path.table);
    const [program = "", ...rest] = migrate("current");
    // A group of its own, because these tools start others.
    const child = Bun.spawn(["setsid", program, ...rest], {
      stdout: "ignore",
      stderr: "ignore",
    });
    await until("the migration waits", server.waiting);
    process.kill(-child.pid, "SIGKILL");
    await child.exited;
    await release();
    await until("its last statement ends", async () => !(await server.waiting()));
    await Bun.sleep(500);
  }
  await clear();
  const left = await present(server);
  await files("published", connect);

  let again = await run(migrate("current"));
  const alone = again.ok;
  if (!alone && path.byHand) {
    await path.byHand(url, server);
    again = await run(migrate("current"));
  }
  const rows = await count();
  await files("current", connect);
  await files("published", connect);
  const complete =
    again.ok &&
    (await run(migrate("current"))).ok &&
    (await present(server)) === NEW_INDEXES.length &&
    alone === !path.byHand &&
    rows === 2 &&
    (await count()) === 4;
  failed ||= !complete;
  console.log(
    `${complete ? "ok" : "FAILED"}: ${path.name}: ${how}: ${left} of 9 stay, then ${alone ? "by itself" : "by hand"}, ${await present(server)} of 9${complete ? "" : `\n${again.output}`}`,
  );
  await server.close();
}

/** SQLite: the disk is full, and killed at a dozen moments while it builds the indexes. */
async function sqlite() {
  const base = `${generated}/base.db`;
  const count = (db: Database) =>
    (
      db.query("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]
    ).filter(({ name }) => NEW_INDEXES.includes(name)).length;
  const use =
    (file: string): Connect =>
    async () =>
      new Database(file) as never;
  const db = new Database(base);
  await (await getMigrations(multiTenant("published", db as never))).runMigrations();
  await files("published", use(base));
  db.exec(`INSERT INTO helpdeskMessage (id, scopeKey, conversationId, authorType, visibility, body, dedupeKey, createdAt)
    WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < 200000)
    SELECT 'k' || i, scopeKey, conversationId, authorType, visibility, body, 'k' || i, createdAt FROM s, helpdeskMessage`);
  const command = (file: string) => ["bun", import.meta.path, "migrate", "sqlite", file, "current"];
  const works = async (file: string) => {
    await must(command(file));
    await must(command(file));
    await files("current", use(file));
    await files("published", use(file));
    const now = new Database(file);
    const sound = Object.values(now.query("PRAGMA integrity_check").get() as object)[0] === "ok";
    return sound && count(now) === NEW_INDEXES.length;
  };

  const full = `${generated}/full.db`;
  cpSync(base, full);
  const small = new Database(full);
  const { page_count } = small.query("PRAGMA page_count").get() as { page_count: number };
  small.exec(`PRAGMA max_page_count = ${page_count + 1000}`);
  const error = await (await getMigrations(multiTenant("current", small as never)))
    .runMigrations()
    .then(() => null, String);
  const left = count(small);
  small.close();
  let ok = error !== null && (await works(full));
  failed ||= !ok;
  console.log(
    `${ok ? "ok" : "FAILED"}: Better Auth, sqlite: a statement fails: ${left} of 9 stay, then by itself (${error})`,
  );

  const timed = `${generated}/timed.db`;
  cpSync(base, timed);
  const start = performance.now();
  await must(command(timed));
  const whole = performance.now() - start;
  const seen: number[] = [];
  let open = 0;
  ok = true;
  for (let round = 0; round < 12; round++) {
    const file = `${generated}/killed-${round}.db`;
    cpSync(base, file);
    const child = Bun.spawn(command(file), { stdout: "ignore", stderr: "ignore" });
    await Bun.sleep(whole * (0.4 + round * 0.05));
    child.kill("SIGKILL");
    await child.exited;
    if (existsSync(`${file}-journal`)) open++;
    seen.push(count(new Database(file)));
    if (!(await works(file))) ok = false;
    rmSync(file);
  }
  failed ||= !ok;
  console.log(
    `${ok ? "ok" : "FAILED"}: Better Auth, sqlite: the process is killed 12 times: ${seen} of 9 stay, ${open} in the middle of a statement, then by itself`,
  );
}

const [task, kind, url = "", version] = process.argv.slice(2);
if (task === "migrate") {
  let database: unknown;
  if (kind === "sqlite") database = new Database(url);
  else if (kind === "mysql") {
    const { createPool } = await import("mysql2/promise");
    const own = createPool({ uri: url, connectionLimit: 1 });
    if (process.env.GIVE_UP) await own.query("SET SESSION lock_wait_timeout = 1");
    database = own;
  } else {
    const { Pool } = await import("pg");
    const options = process.env.GIVE_UP ? "-c lock_timeout=1000" : "";
    database = new Pool({ connectionString: url, max: 1, options });
  }
  const options = multiTenant(version as Version, database as BetterAuthOptions["database"]);
  await (await getMigrations(options)).runMigrations();
  process.exit(0);
}
const only = task ? new RegExp(task, "i") : /./;
if (only.test("sqlite")) await sqlite();
for (const path of [
  () => native("postgres"),
  () => native("mysql"),
  () => drizzle("postgres"),
  () => drizzle("mysql"),
  prisma,
]) {
  const own = path();
  if (!only.test(own.name)) continue;
  for (const how of ["a statement fails", "the process is killed"] as const) {
    await interrupt(own, how);
  }
}
process.exit(failed ? 1 : 0);
