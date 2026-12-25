import type { BetterAuthOptions, DBAdapter } from "better-auth";
import type { HelpdeskOptions, HelpdeskRepository } from "../../src/index.js";
import { createBetterAuthRepository } from "../../src/repositories/better-auth.js";
import { adapterOf, createAuth, type TestAuth } from "../harness.js";

/**
 * Runs two or three requests at once and decides at each of their steps who goes next: once for
 * every order there is. A step ends when the request arrives at its next one, has finished, or
 * when the database reports that it waits for a lock. Nothing depends on how long something takes.
 */

export type Id = "default" | "serial";
export interface Server {
  name: string;
  database: BetterAuthOptions["database"];
  query(sql: string): Promise<Record<string, unknown>[]>;
  /** Whether anybody waits for a lock in this database. */
  waiting(): Promise<boolean>;
  close(): Promise<void>;
}

/** A new database on the server. The SQL is written with backticks, for all of them. */
export async function connect(kind: "mysql" | "postgres"): Promise<Server> {
  const name = `helpdesk_race_${process.pid}_${Date.now()}`;
  if (kind === "mysql") {
    const { createPool } = await import("mysql2/promise");
    const uri = process.env.TEST_MYSQL_URL;
    if (!uri) throw new Error("Set TEST_MYSQL_URL to a disposable server, without a database name");
    const server = createPool({ uri });
    await server.query(`CREATE DATABASE ${name}`);
    const pool = createPool({ uri, database: name, timezone: "Z", connectionLimit: 8 });
    const rows = async (from: typeof pool, sql: string) =>
      (await from.query(sql))[0] as Record<string, unknown>[];
    const [version] = await rows(server, "SELECT VERSION() AS v, @@transaction_isolation AS i");
    return {
      name: `MySQL ${version?.v}, ${version?.i}`,
      database: pool,
      query: (sql) => rows(pool, sql),
      waiting: async () =>
        (
          await rows(
            server,
            `SELECT 1 FROM performance_schema.data_lock_waits w JOIN performance_schema.data_locks l
               ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID WHERE l.OBJECT_SCHEMA = '${name}' LIMIT 1`,
          )
        ).length > 0,
      async close() {
        await pool.end();
        await server.query(`DROP DATABASE ${name}`);
        await server.end();
      },
    };
  }
  const { Pool } = await import("pg");
  const connectionString = process.env.TEST_POSTGRES_URL;
  if (!connectionString) throw new Error("Set TEST_POSTGRES_URL to a disposable database");
  const server = new Pool({ connectionString });
  await server.query(`CREATE DATABASE ${name}`);
  const url = new URL(connectionString);
  url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: url.href, max: 8 });
  const { rows } = await server.query("SHOW server_version");
  return {
    name: `PostgreSQL ${rows[0].server_version}`,
    database: pool,
    query: async (sql) => (await pool.query(sql.replaceAll("`", '"'))).rows,
    waiting: async () =>
      (
        await server.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'",
          [name],
        )
      ).rows.length > 0,
    async close() {
      await pool.end();
      const open = "SELECT 1 FROM pg_stat_activity WHERE datname = $1";
      while ((await server.query(open, [name])).rows.length > 0) await Bun.sleep(20);
      await server.query(`DROP DATABASE ${name}`);
      await server.end();
    },
  };
}

export const databaseOptions = (server: Server, ids: Id) => ({
  database: server.database,
  emailAndPassword: {
    enabled: true,
    // Hundreds of accounts, whose passwords are not what this is about.
    password: { hash: async (value: string) => value, verify: async () => true },
  },
  ...(ids === "serial" && { advanced: { database: { generateId: "serial" as const } } }),
});

interface Actor {
  gate: (() => void) | null;
  done: boolean;
}

export class Schedule {
  trace: string[] = [];
  #actors = new Map<string, Actor>();
  #running = false;
  constructor(private readonly server: Server) {}

  has(name: string) {
    return this.#actors.has(name);
  }

  /** Waits here until it is this one's turn. */
  step(name: string, at: string): Promise<void> {
    const actor = this.#actors.get(name);
    if (!this.#running || !actor) return Promise.resolve();
    return new Promise((go) => {
      actor.gate = () => {
        actor.gate = null;
        this.trace.push(`${name}:${at}`);
        go();
      };
    });
  }

  async #settle(name: string, actor: Actor) {
    const busy = () => !actor.done && !actor.gate;
    while (busy()) {
      await new Promise((resolve) => setImmediate(resolve));
      if (busy() && (await this.server.waiting())) {
        // It may have arrived between the two questions.
        await Bun.sleep(2);
        if (busy() && (await this.server.waiting())) {
          this.trace.push(`${name} waits`);
          return;
        }
      }
    }
  }

  /** One order. `choice` says who goes at each step; returns how many could have gone. */
  async run(requests: Record<string, () => Promise<unknown>>, choice: number[]): Promise<number[]> {
    this.trace = [];
    this.#actors = new Map(
      Object.keys(requests).map((name) => [name, { gate: null, done: false }]),
    );
    this.#running = true;
    const all: Promise<unknown>[] = [];
    for (const [name, request] of Object.entries(requests)) {
      const actor = this.#actors.get(name) as Actor;
      all.push(
        request().finally(() => {
          actor.done = true;
        }),
      );
      await this.#settle(name, actor);
    }
    const widths: number[] = [];
    for (;;) {
      const ready = [...this.#actors].filter(([, actor]) => actor.gate);
      if (ready.length === 0) {
        if ([...this.#actors.values()].every(({ done }) => done)) break;
        await Bun.sleep(1);
        continue;
      }
      const next = ready[Math.min(choice[widths.length] ?? 0, ready.length - 1)];
      widths.push(ready.length);
      if (!next) break;
      next[1].gate?.();
      await this.#settle(...next);
    }
    await Promise.all(all);
    this.#running = false;
    return widths;
  }
}

/** The adapter, stopping before each call that `at` gives a name to, and before commits. */
export function gated(
  adapter: DBAdapter,
  schedule: Schedule,
  name: string,
  at: (method: string, model: string, inside: boolean) => string | null,
  inside = false,
): DBAdapter {
  return new Proxy(adapter, {
    get(target, method: string) {
      const value = target[method as keyof DBAdapter] as unknown;
      if (typeof value !== "function") return value;
      if (method === "transaction") {
        return async (work: (trx: DBAdapter) => Promise<unknown>) => {
          const begin = at("begin", "", inside);
          if (begin) await schedule.step(name, begin);
          return value.call(target, async (trx: DBAdapter) => {
            const result = await work(gated(trx, schedule, name, at, true));
            const commit = at("commit", "", true);
            if (commit) await schedule.step(name, commit);
            return result;
          });
        };
      }
      return async (input: { model: string }) => {
        const label = at(method, String(input?.model ?? "").replace("helpdesk", ""), inside);
        if (label) await schedule.step(name, label);
        return value.call(target, input);
      };
    },
  });
}

export async function gatedAuth(
  plain: TestAuth,
  options: HelpdeskOptions,
  overrides: Parameters<typeof createAuth>[1],
  gate: (adapter: DBAdapter) => DBAdapter,
  change: (repository: HelpdeskRepository) => HelpdeskRepository = (repository) => repository,
) {
  const repository = change(createBetterAuthRepository(gate(await adapterOf(plain))));
  return createAuth({ ...options, repository }, overrides);
}

export interface Outcome {
  widths: number[];
  wrong: string[];
  trace: string;
  result: string;
}

/** Every order of one case, depth first. Fails the process if one of them is wrong. */
export async function explore(
  label: string,
  run: (choice: number[]) => Promise<Outcome>,
  seconds: number,
) {
  const end = Date.now() + seconds * 1000;
  let choice: number[] | null = [];
  let orders = 0;
  const wrong: Outcome[] = [];
  const results: Record<string, number> = {};
  while (choice && Date.now() < end) {
    const outcome: Outcome = await run(choice);
    orders++;
    results[outcome.result] = (results[outcome.result] ?? 0) + 1;
    if (outcome.wrong.length > 0) wrong.push(outcome);
    const taken: number[] = outcome.widths.map((_, index) => choice?.[index] ?? 0);
    let last = taken.length - 1;
    while (last >= 0 && (taken[last] ?? 0) + 1 >= (outcome.widths[last] ?? 0)) last--;
    choice = last < 0 ? null : [...taken.slice(0, last), (taken[last] ?? 0) + 1];
  }
  const complete = choice === null;
  // A case in which nobody ever succeeds shows nothing.
  if (!Object.keys(results).some((result) => result.includes("ok"))) {
    console.log(`${label}: never succeeds`);
    process.exitCode = 1;
  }
  console.log(
    `${label}: ${orders} orders, ${complete ? "all" : "NOT ALL"}, ${wrong.length} wrong ${JSON.stringify(results)}`,
  );
  if (wrong[0]) {
    const kinds = new Set(wrong.flatMap(({ wrong }) => wrong));
    console.log(
      `  ${[...kinds].join(", ")}\n  for example: ${wrong[0].trace}\n  => ${wrong[0].result}`,
    );
  }
  if (!complete || wrong.length > 0) process.exitCode = 1;
}

export const codeFrom = (error: unknown): string => {
  const { body, message } = error as { body?: { code?: string }; message?: string };
  return body?.code ?? String(message).slice(0, 80);
};
