import { expect, test } from "bun:test";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { getMigrations } from "better-auth/db/migration";
import type { TestAuth } from "./harness.js";
import { signUp } from "./harness.js";
import { integrationOptions } from "./integration-options.js";

type Rows = Record<string, unknown>[];
export interface Sql {
  /** On one connection, with `?` for a value. */
  run(sql: string, values?: string[]): Promise<{ rows: Rows }>;
  kind: "sqlite" | "mysql" | "postgres";
}

const documented = await Bun.file("docs/DATABASE-DESIGN.md").text();
const [job = "", keys = ""] = [
  ...documented.slice(documented.indexOf("## Ids of deleted users")).matchAll(/```sql\n(.*?)```/gs),
].map((match) => match[1] ?? "");
const statements = (block: string) =>
  block
    .replace(/^--.*$/gm, "")
    .split(";")
    .map((sql) => sql.trim())
    .filter(Boolean);

/**
 * Runs the SQL of docs/DATABASE-DESIGN.md as it is printed. It looks for users in the whole
 * database, so nothing else may use it meanwhile, and it must have no foreign keys to `user`.
 */
export function deletedUsersTest(
  name: string,
  database: BetterAuthOptions["database"],
  sql: Sql,
  generateId?: "uuid" | "serial",
) {
  const { run, kind } = sql;
  const all = statements(job).filter((text) => kind === "mysql" || !text.startsWith("SET"));
  const finds = all.filter((text) => text.startsWith("SELECT"));
  const clears = all.filter((text) => text.startsWith("UPDATE"));
  const settings = all.filter((text) => text.startsWith("SET"));
  const without = (text: string) => (kind === "mysql" ? text : text.replace(" LIMIT 1000", ""));

  test(`${name}: the documented job removes ids of deleted users, and no others`, async () => {
    expect([finds.length, clears.length]).toEqual([3, 3]);
    const options = integrationOptions(database, {}, generateId);
    const auth = betterAuth(options) as unknown as TestAuth;
    const { api } = auth;
    const [gone, alive] = [await signUp(auth), await signUp(auth)];
    const file = async ({ id, headers }: typeof gone) => {
      const { ticket, conversation } = await api.createHelpdeskCustomerTicket({
        body: { subject: "S", body: "B" },
        headers,
      });
      const assigned = { ticketId: ticket.id, assigneeId: id };
      await api.assignHelpdeskTicket({ body: assigned, headers });
      await api.sendHelpdeskMessage({
        body: { conversationId: conversation.id, body: "R" },
        headers,
      });
      return ticket.id;
    };
    const [first, second, theirs] = [await file(gone), await file(gone), await file(alive)];
    const count = async ({ id }: typeof gone) => {
      const counts: number[] = [];
      for (const [table, column] of [
        ["helpdeskContact", "userId"],
        ["helpdeskTicket", "assigneeId"],
        ["helpdeskMessage", "authorUserId"],
      ]) {
        const { rows } = await run(`SELECT id FROM \`${table}\` WHERE \`${column}\` = ?`, [id]);
        counts.push(rows.length);
      }
      return counts;
    };
    expect(await count(gone)).toEqual([1, 2, 2]);
    // By SQL, so the plugin does not notice, as if its process had died.
    await run("DELETE FROM `session` WHERE `userId` = ?", [gone.id]);
    await run("DELETE FROM `account` WHERE `userId` = ?", [gone.id]);
    await run("DELETE FROM `user` WHERE `id` = ?", [gone.id]);

    for (const text of settings) await run(text);
    const found: string[][] = [];
    for (const text of finds) found.push((await run(text)).rows.map(({ id }) => String(id)));
    for (const ids of found) expect(ids).toEqual([gone.id]);
    // Between the two steps, somebody gives one of the tickets to a living user.
    await api.assignHelpdeskTicket({
      body: { ticketId: second, assigneeId: alive.id },
      headers: alive.headers,
    });
    for (const [index, text] of clears.entries()) {
      for (const id of found[index] ?? []) await run(without(text), [id]);
    }
    expect(await count(gone)).toEqual([0, 0, 0]);
    expect(await count(alive)).toEqual([1, 2, 1]);
    const get = async (ticketId: string) =>
      (await api.getHelpdeskTicket({ query: { ticketId }, headers: alive.headers })).assigneeId;
    expect([await get(first), await get(second), await get(theirs)]).toEqual([
      null,
      alive.id,
      alive.id,
    ]);
    for (const text of finds) expect((await run(text)).rows).toEqual([]);
  });

  if (kind !== "mysql") return;
  test(`${name}: the documented foreign keys can be added, and nothing remains to migrate`, async () => {
    for (const text of statements(keys)) await run(text);
    const options = integrationOptions(database, {}, generateId);
    const auth = betterAuth(options) as unknown as TestAuth;
    const user = await signUp(auth);
    const { ticket } = await auth.api.createHelpdeskCustomerTicket({
      body: { subject: "S", body: "B" },
      headers: user.headers,
    });
    const assigned = { ticketId: ticket.id, assigneeId: user.id };
    await auth.api.assignHelpdeskTicket({ body: assigned, headers: user.headers });
    await run("DELETE FROM `user` WHERE `id` = ?", [user.id]);
    const { rows } = await run("SELECT assigneeId FROM helpdeskTicket WHERE id = ?", [ticket.id]);
    expect(rows[0]?.assigneeId).toBeNull();
    const pending = await getMigrations(options);
    expect([pending.toBeCreated, pending.toBeAdded, pending.toBeAddedIndexes]).toEqual([
      [],
      [],
      [],
    ]);
  });
}
