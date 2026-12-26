import { expect, test } from "bun:test";
import { betterAuth, type DBAdapter } from "better-auth";
import type { Pool } from "mysql2/promise";
import { createBetterAuthRepository } from "../src/repositories/better-auth.js";
import { adapterOf, signUp, type TestAuth } from "./harness.js";
import { integrationOptions } from "./integration-options.js";

/**
 * An erasure deletes messages ticket by ticket, `forgetUser` goes through them by their ids. Here
 * each of them gets a row that the other one needs next, and MySQL ends the smaller one. Needs a
 * database without foreign keys to `user`, so that nobody but the plugin removes the id.
 */
export function deadlockTest(name: string, pool: Pool) {
  test(`${name}: a deleted user is forgotten although an erasure is in the way`, async () => {
    const logged: string[] = [];
    const open = (repository?: ReturnType<typeof createBetterAuthRepository>) =>
      betterAuth({
        ...integrationOptions(pool, { ...(repository && { repository }) }),
        logger: { log: (level, message) => level === "error" && logged.push(message) },
      }) as unknown as TestAuth;
    const auth = open();
    const [boss, leaver] = [await signUp(auth), await signUp(auth)];
    const { contact } = await auth.api.createHelpdeskContact({
      body: { email: `${crypto.randomUUID()}@example.com` },
      headers: boss.headers,
    });
    // More than one portion of 100.
    const tickets: string[] = [];
    for (let i = 0; i < 120; i++) {
      const body = { contactId: contact.id, subject: "S", body: "B" };
      const { ticket } = await auth.api.createHelpdeskTicket({ body, headers: leaver.headers });
      tickets.push(ticket.id);
    }
    const [[order]] = (await pool.query(
      "SELECT MIN(id) AS first, MAX(id) AS last FROM helpdeskTicket WHERE contactId = ?",
      [contact.id],
    )) as unknown as [[{ first: string; last: string }]];
    // With few messages MySQL reads, and locks, all of them instead of going by their ids.
    const visitor = { email: `${crypto.randomUUID()}@example.com`, subject: "S", body: "B" };
    const { conversation } = await auth.api.ingestHelpdeskTicket({ body: visitor });
    for (let have = 1; have < 5000; have *= 2) {
      await pool.query(
        `INSERT INTO helpdeskMessage (id, scopeKey, conversationId, authorType, visibility, body, dedupeKey, createdAt)
         SELECT CONCAT('z', MD5(CONCAT(id, ?))), scopeKey, conversationId, authorType, visibility, body, CONCAT('z', MD5(CONCAT(id, ?))), createdAt
         FROM helpdeskMessage WHERE conversationId = ?`,
        [have, have, conversation.id],
      );
    }
    await pool.query("ANALYZE TABLE helpdeskMessage");
    // `forgetUser` locks the message of the last ticket and then wants that of the first one.
    for (const [id, ticketId] of [
      ["0", order.last],
      ["1", order.first],
    ]) {
      await pool.query(
        `UPDATE helpdeskMessage SET id = ? WHERE conversationId =
           (SELECT id FROM helpdeskConversation WHERE ticketId = ?)`,
        [id, ticketId],
      );
    }

    const reached = Promise.withResolvers<void>();
    const go = Promise.withResolvers<void>();
    let deletions = 0;
    let deadlocks = 0;
    const spied = <T extends object>(adapter: T): T =>
      new Proxy(adapter, {
        get(target, method) {
          // biome-ignore lint/suspicious/noExplicitAny: any method of the adapter
          const own = (target as any)[method];
          if (method === "transaction") {
            return (work: (trx: object) => unknown) => own((trx: object) => work(spied(trx)));
          }
          if (method !== "deleteMany" && method !== "updateMany") return own;
          return async (input: { model: string }) => {
            const result = await own(input).catch((error: { code?: string }) => {
              // Only `forgetUser` updates messages. An erasure has always been repeated.
              const forgetting = method === "updateMany" && input.model === "helpdeskMessage";
              if (forgetting && error.code === "ER_LOCK_DEADLOCK") deadlocks++;
              throw error;
            });
            if (method === "deleteMany" && input.model === "helpdeskMessage" && ++deletions === 1) {
              reached.resolve();
              await go.promise;
            }
            return result;
          };
        },
      });
    const watched = open(createBetterAuthRepository(spied<DBAdapter>(await adapterOf(auth))));
    const erasing = watched.api.deleteHelpdeskContact({
      body: { contactId: contact.id, mode: "erase" },
      headers: boss.headers,
    });
    await reached.promise;
    const deleting = (await watched.$context).internalAdapter.deleteUser(leaver.id);
    for (let waiting = false; !waiting; await Bun.sleep(5)) {
      const [rows] = await pool.query(
        `SELECT 1 FROM performance_schema.data_locks
         WHERE OBJECT_SCHEMA = DATABASE() AND LOCK_STATUS = 'WAITING'`,
      );
      waiting = (rows as unknown[]).length > 0;
    }
    go.resolve();
    await Promise.all([erasing, deleting]);
    expect({ deadlocks: deadlocks > 0, logged }).toEqual({ deadlocks: true, logged: [] });
    const [left] = await pool.query("SELECT id FROM helpdeskMessage WHERE authorUserId = ?", [
      leaver.id,
    ]);
    expect(left).toEqual([]);
  }, 30_000);
}
