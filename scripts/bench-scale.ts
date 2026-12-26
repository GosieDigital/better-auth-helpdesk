import type { BetterAuthOptions } from "better-auth";
import { createAuth, signUp } from "../tests/harness.js";

// How long visitors wait while somebody is deleted. By hand, not in CI:
//   bun scripts/bench-scale.ts mysql|postgres default|serial <tickets> [messages for each ticket]
// Below 5,000 tickets, every measurement gets a table of that size; above, all share one. The
// operation runs in a process of its own, so that it takes the visitors' database and not their
// JavaScript. Set TEST_MYSQL_URL or TEST_POSTGRES_URL to a disposable server.
const [kind = "", ids = "default", size = "100000", perTicket = "10"] = process.argv.slice(2);
const serial = ids === "serial";
const tickets = Number(size);
const small = tickets < 5000;
const VISITORS = 8;
const SECONDS = Number(process.env.BENCH_SECONDS ?? 10);
const OTHER_TENANTS = 1000;

interface Database {
  pool: BetterAuthOptions["database"];
  query(sql: string): Promise<Record<string, unknown>[]>;
  /** Of the connections that were opened here. */
  processes: number[];
  end(): Promise<void>;
}
async function connect(name: string, connections: number): Promise<Database> {
  const processes: number[] = [];
  if (kind === "mysql") {
    const { createPool } = await import("mysql2/promise");
    const pool = createPool({
      uri: process.env.TEST_MYSQL_URL ?? "",
      timezone: "Z",
      connectionLimit: connections,
      ...(name && { database: name }),
    });
    pool.on("connection", ({ threadId }) => processes.push(Number(threadId)));
    const query = async (sql: string) => (await pool.query(sql))[0] as Record<string, unknown>[];
    return { pool, query, processes, end: () => pool.end() };
  }
  const { Pool } = await import("pg");
  const url = new URL(process.env.TEST_POSTGRES_URL ?? "");
  if (name) url.pathname = `/${name}`;
  const pool = new Pool({ connectionString: url.href, max: connections });
  pool.on("connect", (client) =>
    processes.push(Number((client as unknown as { processID: number }).processID)),
  );
  const query = async (sql: string) => (await pool.query(sql.replaceAll("`", '"'))).rows;
  return { pool, query, processes, end: () => pool.end() };
}
const application = ({ pool }: Database) =>
  createAuth(
    {
      agents: { resolveRoles: () => "admin" },
      customers: { allowAnonymous: true, canSubmit: () => true },
    },
    {
      database: pool,
      ...(serial && { advanced: { database: { generateId: "serial" } } }),
    },
  );
const now = () => performance.timeOrigin + performance.now();

/** The process that deletes and merges. One line in, one line out. */
async function worker(name: string, cookie: string) {
  const database = await connect(name, 2);
  const auth = await application(database);
  const { internalAdapter } = await auth.$context;
  const headers = new Headers({ cookie });
  await database.query("SELECT 1");
  for await (const line of console) {
    const { operation, id, other } = JSON.parse(line || "{}");
    if (!operation) continue;
    const from = now();
    let error: string | null = null;
    try {
      if (operation === "user") await internalAdapter.deleteUser(id);
      else if (operation === "merge") {
        const body = { sourceId: id, targetId: other };
        await auth.api.mergeHelpdeskContacts({ body, headers });
      } else {
        const body = { contactId: id, mode: operation };
        await auth.api.deleteHelpdeskContact({ body, headers });
      }
    } catch (cause) {
      error = String((cause as { body?: { code?: string } }).body?.code ?? cause).slice(0, 100);
    }
    console.log(JSON.stringify({ from, to: now(), error, processes: database.processes }));
  }
}

async function main() {
  const name = `helpdesk_bench_${process.pid}`;
  const server = await connect("", 2);
  await server.query(`CREATE DATABASE ${name}`);
  const database = await connect(name, VISITORS + 2);
  const { query } = database;
  const auth = await application(database);
  const { api } = auth;
  const agent = await signUp(auth);
  const { headers } = agent;
  const {
    ticket: { contactId },
  } = await api.ingestHelpdeskTicket({
    body: { email: "first@example.com", subject: "S", body: "B" },
  });
  await api.deleteHelpdeskContact({ body: { contactId, mode: "erase" }, headers });

  const [settings] = await server.query(
    kind === "mysql"
      ? "SELECT VERSION() AS version, @@transaction_isolation AS isolation_level, @@innodb_buffer_pool_size DIV 1048576 AS pool_mib, @@innodb_flush_log_at_trx_commit AS flush_at_commit, @@sync_binlog AS sync_binlog"
      : "SELECT current_setting('server_version') AS version, current_setting('default_transaction_isolation') AS isolation_level, current_setting('shared_buffers') AS pool, current_setting('fsync') AS fsync",
  );
  console.log(`${kind} ${JSON.stringify(settings)}, Bun ${Bun.version}`);
  console.log(
    `${ids} ids, ${tickets} tickets, ${tickets * Number(perTicket)} messages, ${VISITORS} visitors without pause`,
  );

  // Which contacts have how many tickets. All others share the rest, and most are elsewhere.
  const groups = small
    ? [{ tickets: Math.min(100, Math.floor(tickets / 2)), contacts: 1 }]
    : [
        ...(tickets >= 500_000 ? [{ tickets: 50_000, contacts: 1 }] : []),
        { tickets: 10_000, contacts: 3 },
        { tickets: 1000, contacts: 8 },
        { tickets: 20, contacts: 600 },
      ];
  const BUSY = small ? 20 : 10_000;
  const own = "instance:default";
  const id = (letter: string, n: string) => (serial ? n : `MD5(CONCAT('${letter}', ${n}))`);
  const most = Math.max(tickets * Number(perTicket), 5000);
  await query("CREATE TABLE numbers (n INT PRIMARY KEY)");
  await query("INSERT INTO numbers VALUES (1)");
  for (let have = 1; have < most; have *= 2) {
    await query(`INSERT INTO numbers SELECT n + ${have} FROM numbers WHERE n + ${have} <= ${most}`);
  }

  const TABLES = ["AccessToken", "Message", "Conversation", "Ticket", "Outbox", "Contact"];
  let offset = 1000;
  /** Fills the tables, and returns the ids of the contacts of each group. */
  async function fill() {
    offset += most + 5000;
    const at = (n: string) => `(${n} + ${offset})`;
    let contact = 0;
    let ticket = 0;
    const owners: string[] = [];
    const found = new Map<number, string[]>();
    for (const group of groups) {
      const first = `${contact} + 1 + (n - ${ticket + 1}) DIV ${group.tickets}`;
      const until = ticket + group.tickets * group.contacts;
      owners.push(
        `WHEN n <= ${until} THEN ${kind === "mysql" ? first : first.replace("DIV", "/")}`,
      );
      found.set(
        group.tickets,
        Array.from({ length: group.contacts }, (_, k) => String(contact + k + 1)),
      );
      contact += group.contacts;
      ticket = until;
    }
    const rest = small ? 50 : Math.floor(tickets / 4);
    const owner = `CASE ${owners.join(" ")} ELSE ${contact} + 1 + (n % ${rest}) END`;
    const scopeOf = (contactNumber: string) =>
      small
        ? `'${own}'`
        : `CASE WHEN ${contactNumber} <= ${contact} OR ${contactNumber} % 10 = 0 THEN '${own}' ELSE CONCAT('organization:', ${contactNumber} % ${OTHER_TENANTS}) END`;
    await query(`INSERT INTO \`helpdeskContact\` (\`id\`, \`scopeKey\`, \`identityKey\`, \`email\`, \`emailVerified\`, \`version\`, \`createdAt\`)
      SELECT ${id("c", at("n"))}, ${scopeOf("n")}, CONCAT('email:', ${at("n")}), CONCAT(${at("n")}, '@example.com'), FALSE, 0, NOW()
      FROM numbers WHERE n <= ${contact + rest}`);
    await query(`INSERT INTO \`helpdeskTicket\` (\`id\`, \`scopeKey\`, \`contactId\`, \`subject\`, \`status\`, \`priority\`, \`assigneeId\`, \`version\`, \`dedupeKey\`, \`createdAt\`, \`updatedAt\`)
      SELECT ${id("t", at("n"))}, ${scopeOf(`(${owner})`)}, ${id("c", at(`(${owner})`))}, 'Subject', 'open', 'normal', CASE WHEN n > ${tickets - BUSY} THEN ${busy} ELSE NULL END, 1, CONCAT('t', ${at("n")}), NOW(), NOW()
      FROM numbers WHERE n <= ${tickets}`);
    await query(`INSERT INTO \`helpdeskConversation\` (\`id\`, \`scopeKey\`, \`ticketId\`, \`contactId\`, \`channel\`, \`createdAt\`)
      SELECT ${id("v", at("n"))}, ${scopeOf(`(${owner})`)}, ${id("t", at("n"))}, ${id("c", at(`(${owner})`))}, 'api', NOW()
      FROM numbers WHERE n <= ${tickets}`);
    const ofMessage = `(SELECT n, 1 + (n - 1) % ${tickets} AS k FROM numbers WHERE n <= ${tickets * Number(perTicket)}) m`;
    const messageOwner = owner.replaceAll(/\bn\b/g, "k");
    await query(`INSERT INTO \`helpdeskMessage\` (\`id\`, \`scopeKey\`, \`conversationId\`, \`authorType\`, \`authorContactId\`, \`visibility\`, \`body\`, \`dedupeKey\`, \`createdAt\`)
      SELECT ${id("m", at("n"))}, ${scopeOf(`(${messageOwner})`)}, ${id("v", at("k"))}, 'contact', ${id("c", at(`(${messageOwner})`))}, 'public', REPEAT('x', 200), CONCAT('m', ${at("n")}), NOW()
      FROM ${ofMessage}`);
    await query(`INSERT INTO \`helpdeskAccessToken\` (\`id\`, \`scopeKey\`, \`tokenHash\`, \`ticketId\`, \`contactId\`, \`expiresAt\`, \`createdAt\`)
      SELECT ${id("a", at("n"))}, ${scopeOf(`(${owner})`)}, CONCAT('h', ${at("n")}), ${id("t", at("n"))}, ${id("c", at(`(${owner})`))}, '2037-01-01', NOW()
      FROM numbers WHERE n <= ${tickets} AND n % 2 = 0`);
    for (const table of TABLES) {
      if (kind === "mysql") await query(`ANALYZE TABLE \`helpdesk${table}\``);
      else {
        await query(`VACUUM ANALYZE \`helpdesk${table}\``);
        if (serial) {
          await query(
            `SELECT setval(pg_get_serial_sequence('"helpdesk${table}"', 'id'), ${offset + most + 5000})`,
          );
        }
      }
    }
    const result = new Map<number, string[]>();
    for (const [count, numbers] of found) {
      const rows = await query(
        `SELECT \`id\` FROM \`helpdeskContact\` WHERE \`identityKey\` IN (${numbers.map((n) => `'email:${Number(n) + offset}'`).join()})`,
      );
      result.set(
        count,
        rows.map((row) => String(row.id)),
      );
    }
    return result;
  }
  const user = async (count: number) => {
    const all: string[] = [];
    const { internalAdapter } = await auth.$context;
    for (let k = 0; k < count; k++) {
      const { id } = await internalAdapter.createUser(
        {
          name: "Idle",
          email: `${crypto.randomUUID()}@example.com`,
        } as never,
        undefined as never,
      );
      all.push(String(id));
    }
    return all;
  };
  const [busyId = ""] = await user(1);
  const busy = serial ? busyId : `'${busyId}'`;

  const child = Bun.spawn(["bun", import.meta.path, ...process.argv.slice(2)], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
    env: { ...process.env, BENCH_WORKER: name, BENCH_COOKIE: headers.get("cookie") ?? "" },
  });
  const lines = (async function* () {
    let text = "";
    for await (const chunk of child.stdout) {
      text += new TextDecoder().decode(chunk);
      const parts = text.split("\n");
      text = parts.pop() ?? "";
      yield* parts;
    }
  })();
  interface Done {
    from: number;
    to: number;
    error: string | null;
    processes: number[];
  }
  const ask = async (request: { operation: string; id: string; other?: string }): Promise<Done> => {
    child.stdin.write(`${JSON.stringify(request)}\n`);
    child.stdin.flush();
    return JSON.parse((await lines.next()).value as string);
  };
  let { processes } = await ask({ operation: "user", id: (await user(1))[0] ?? "" });

  // Who waits for a lock that the worker holds, asked every few milliseconds.
  const watcher = await connect("", 1);
  const waitsFor = () => {
    const blockers = processes.join() || "0";
    return watcher.query(
      kind === "mysql"
        ? `SELECT CONCAT(w.REQUESTING_THREAD_ID, '/', w.REQUESTING_ENGINE_LOCK_ID) AS w FROM performance_schema.data_lock_waits w JOIN performance_schema.threads t ON t.THREAD_ID = w.BLOCKING_THREAD_ID WHERE t.PROCESSLIST_ID IN (${blockers})`
        : `SELECT CONCAT(pid, '/', query_start) AS w FROM pg_stat_activity WHERE datname = '${name}' AND wait_event_type = 'Lock' AND pg_blocking_pids(pid) && ARRAY[${blockers}]`,
    );
  };

  /** Requests of visitors and agents until `stop`. None of them is about whoever is deleted. */
  async function traffic() {
    const known: { email: string; token: string; conversationId: string }[] = [];
    for (let k = 0; k < VISITORS; k++) {
      const email = `known-${crypto.randomUUID()}@example.com`;
      const { conversation, accessToken } = await api.ingestHelpdeskTicket({
        body: { email, subject: "S", body: "B", issueAccessToken: true },
      });
      known.push({ email, token: accessToken ?? "", conversationId: conversation.id });
    }
    const took: { from: number; to: number; what: string }[] = [];
    const errors: string[] = [];
    const waits = new Map<string, { from: number; to: number }>();
    let running = true;
    const visitor = async (k: number) => {
      const { email, token, conversationId } = known[k] as (typeof known)[number];
      const body = { subject: "S", body: "B" };
      const requests: [string, () => Promise<unknown>][] = [
        [
          "files, new",
          () =>
            api.ingestHelpdeskTicket({
              body: { ...body, email: `${crypto.randomUUID()}@example.com` },
            }),
        ],
        ["files, known", () => api.ingestHelpdeskTicket({ body: { ...body, email } })],
        [
          "replies",
          () =>
            api.sendHelpdeskCustomerMessage({
              body: { conversationId, body: "R" },
              headers: new Headers({ "x-helpdesk-token": token }),
            }),
        ],
        [
          "agent replies",
          () => api.sendHelpdeskMessage({ body: { conversationId, body: "R" }, headers }),
        ],
      ];
      for (let round = k; running; round++) {
        const [what, request] = requests[round % requests.length] as (typeof requests)[number];
        const from = now();
        await request().catch((error) => {
          errors.push(String(error.body?.code ?? error.code ?? error).slice(0, 80));
        });
        took.push({ from, to: now(), what });
      }
    };
    const watch = async () => {
      while (running) {
        for (const { w } of await waitsFor()) {
          const seen = waits.get(String(w));
          if (seen) seen.to = now();
          else waits.set(String(w), { from: now(), to: now() });
        }
        await Bun.sleep(3);
      }
    };
    const all = [watch(), ...known.map((_, k) => visitor(k))];
    return {
      took,
      errors,
      waits,
      async stop() {
        running = false;
        await Promise.all(all);
      },
    };
  }

  const percentile = (sorted: number[], share: number) =>
    sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * share) - 1)] ?? Number.NaN;
  const ms = (value: number) => (value < 10 ? value.toFixed(1) : value.toFixed(0));
  console.log(
    "| Meanwhile | Runs | Median, slowest | Requests | p50 | p95 | p99 | Slowest | Waited for it | Longest | Errors |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  function report(what: string, runs: Done[], loads: Awaited<ReturnType<typeof traffic>>[]) {
    const failed = runs.flatMap(({ error }) => error ?? []);
    const during = loads
      .flatMap(({ took }) => took)
      .filter(
        (one) => runs.length === 0 || runs.some((run) => one.to > run.from && one.from < run.to),
      )
      .map(({ from, to }) => to - from)
      .sort((a, b) => a - b);
    const lasted = runs.map(({ from, to }) => to - from).sort((a, b) => a - b);
    const waited = loads
      .flatMap(({ waits }) => [...waits.values()])
      .map(({ from, to }) => to - from);
    const errors = [
      ...loads.flatMap(({ errors }) => errors),
      ...failed.map((e) => `operation: ${e}`),
    ];
    console.log(
      `| ${[
        what,
        runs.length || "",
        runs.length ? `${ms(percentile(lasted, 0.5))}, ${ms(lasted.at(-1) ?? 0)} ms` : "",
        during.length,
        ...[0.5, 0.95, 0.99].map((share) => ms(percentile(during, share))),
        ms(during.at(-1) ?? Number.NaN),
        waited.length,
        waited.length ? `~${ms(Math.max(...waited) + 3)} ms` : "",
        errors.length ? `${errors.length}: ${[...new Set(errors)].join("; ")}` : "none",
      ].join(" | ")} |`,
    );
  }

  if (small) {
    type Contacts = Map<number, string[]>;
    const [count = 0] = groups.map((group) => group.tickets);
    const one = async (contacts: Contacts) => contacts.get(count)?.[0] ?? "";
    const target = async () =>
      String(
        (
          await query(
            `SELECT \`id\` FROM \`helpdeskContact\` WHERE \`identityKey\` = 'email:${offset + 2}'`,
          )
        )[0]?.id,
      );
    const cases: [string, ((contacts: Contacts) => Promise<Parameters<typeof ask>[0]>) | null][] = [
      ["nothing", null],
      [`erasing ${count} tickets`, async (all) => ({ operation: "erase", id: await one(all) })],
      ["anonymizing", async (all) => ({ operation: "anonymize", id: await one(all) })],
      [
        `merging ${count} tickets`,
        async (all) => ({ operation: "merge", id: await one(all), other: await target() }),
      ],
      ["deleting an idle user", async () => ({ operation: "user", id: (await user(1))[0] ?? "" })],
      ["nothing, again", null],
    ];
    for (const [what, request] of cases) {
      const runs: Done[] = [];
      const loads = [];
      for (let round = 0; round < 40; round++) {
        for (const table of TABLES) await query(`DELETE FROM \`helpdesk${table}\``);
        const input = await request?.(await fill());
        if (!request) await fill();
        const load = await traffic();
        await Bun.sleep(50);
        if (input) {
          const done = await ask(input);
          processes = done.processes;
          runs.push(done);
        } else await Bun.sleep(100);
        await load.stop();
        loads.push(load);
      }
      report(what, runs, loads);
    }
  } else {
    const contacts = await fill();
    console.error(`filled after ${Math.round(performance.now() / 1000)} s`);
    const measure = async (
      what: string,
      next: ((round: number) => Parameters<typeof ask>[0] | null) | null,
    ) => {
      const load = await traffic();
      await Bun.sleep(500);
      const runs: Done[] = [];
      const end = now() + SECONDS * 1000;
      if (!next) await Bun.sleep(SECONDS * 1000);
      for (let round = 0; next && (now() < end || round < 3); round++) {
        const request = next(round);
        if (!request) break;
        const done = await ask(request);
        processes = done.processes;
        runs.push(done);
      }
      await load.stop();
      report(what, runs, [load]);
    };
    // Warm.
    await measure("nothing (warming up)", null);
    await measure("nothing", null);
    const pick = (count: number) => contacts.get(count) ?? [];
    const idle = await user(300);
    await measure("deleting users without tickets", (k) =>
      idle[k] ? { operation: "user", id: idle[k] } : null,
    );
    const twenty = pick(20);
    await measure("erasing 20 tickets each", (k) =>
      k < 400 && twenty[k] ? { operation: "erase", id: twenty[k] } : null,
    );
    const thousand = pick(1000);
    await measure("merging 1,000 tickets each", (k) =>
      k < 3 && thousand[k] && twenty[500 + k]
        ? { operation: "merge", id: thousand[k], other: twenty[500 + k] }
        : null,
    );
    await measure("erasing 1,000 tickets each", (k) =>
      thousand[k + 3] ? { operation: "erase", id: thousand[k + 3] as string } : null,
    );
    await measure("deleting a user with 10,000 tickets", (k) =>
      k === 0 ? { operation: "user", id: busyId } : null,
    );
    const many = pick(10_000);
    await measure("erasing 10,000 tickets each", (k) =>
      many[k] ? { operation: "erase", id: many[k] } : null,
    );
    if (pick(50_000)[0]) {
      await measure("erasing 50,000 tickets", (k) =>
        k === 0 ? { operation: "erase", id: pick(50_000)[0] as string } : null,
      );
    }
    await measure("nothing, again", null);
  }
  child.kill();
  await Promise.all([watcher.end(), database.end()]);
  await child.exited;
  await server.query(`DROP DATABASE ${name}`);
  await server.end();
}

if (kind !== "mysql" && kind !== "postgres") throw new Error("Which server: mysql or postgres?");
const { BENCH_WORKER, BENCH_COOKIE } = process.env;
if (BENCH_WORKER) await worker(BENCH_WORKER, BENCH_COOKIE ?? "");
else await main();
process.exit();
