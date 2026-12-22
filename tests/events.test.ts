import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HelpdeskEvent, HelpdeskOptions } from "../src/index.js";
import { codeOf, createAuth, signUp } from "./harness.js";

async function setup(options: HelpdeskOptions) {
  const database = new Database(":memory:");
  const auth = await createAuth(
    { agents: { resolveRoles: () => "admin" }, ...options },
    { database },
  );
  const { id, headers } = await signUp(auth);
  const { contact } = await auth.api.createHelpdeskContact({
    body: { email: "c@example.com" },
    headers,
  });
  return {
    auth,
    database,
    headers,
    userId: id,
    create: () =>
      auth.api.createHelpdeskTicket({
        body: { contactId: contact.id, subject: "S", body: "B" },
        headers,
      }),
    outbox: () =>
      database.query("SELECT type, status, attempts FROM helpdeskOutbox").all() as {
        type: string;
        status: string;
        attempts: number;
      }[],
    /** Makes every waiting event due now, instead of sleeping through the backoff. */
    fastForward: () =>
      database.run('UPDATE helpdeskOutbox SET "availableAt" = ?', [new Date(0).toISOString()]),
  };
}

describe("events", () => {
  test("every operation publishes its events, and delivered events leave the outbox", async () => {
    const events: HelpdeskEvent[] = [];
    const { auth, headers, userId, create, outbox } = await setup({
      providers: { realtime: { publish: (event) => void events.push(event) } },
    });
    const take = () => events.splice(0).map((event) => event.type);

    const { ticket, conversation } = await create();
    expect(take()).toEqual(["ticket.created", "conversation.created", "message.sent"]);

    const ticketId = ticket.id;
    await auth.api.assignHelpdeskTicket({ body: { ticketId, assigneeId: userId }, headers });
    expect(events[0]).toMatchObject({
      type: "ticket.assigned",
      scope: { type: "instance", id: "default" },
      actor: { type: "agent", id: userId },
      data: { ticketId, assigneeId: userId, previousAssigneeId: null },
    });
    expect(take()).toEqual(["ticket.assigned"]);

    await auth.api.updateHelpdeskTicket({ body: { ticketId, status: "resolved" }, headers });
    expect(take()).toEqual(["ticket.updated"]);
    await auth.api.ingestHelpdeskMessage({
      body: { conversationId: conversation.id, body: "Hi" },
    });
    expect(take()).toEqual(["message.received", "ticket.updated"]);
    await auth.api.updateHelpdeskTicket({ body: { ticketId, status: "closed" }, headers });
    expect(take()).toEqual(["ticket.updated", "ticket.closed"]);
    expect(outbox()).toEqual([]);
  });

  test("stores nothing for events without a listener", async () => {
    const { create, outbox } = await setup({
      outbox: { dispatch: "manual" },
      hooks: { afterTicketClosed: () => {} },
    });
    await create();
    expect(outbox()).toEqual([]);
  });

  test("the outbox never contains message bodies", async () => {
    const { create, database } = await setup({
      outbox: { dispatch: "manual" },
      hooks: { afterMessageSend: () => {} },
    });
    await create();
    const [row] = database.query("SELECT payload FROM helpdeskOutbox").all() as {
      payload: string;
    }[];
    expect(Object.keys(JSON.parse(row?.payload ?? "{}").data).sort()).toEqual(
      ["conversationId", "messageId", "ticketId", "visibility"].sort(),
    );
  });

  test("a failing after hook does not fail the operation, and is retried with the same id", async () => {
    const ids: string[] = [];
    const { auth, create, outbox, fastForward } = await setup({
      hooks: {
        async afterTicketCreate(event, { repository }) {
          ids.push(event.id);
          // The operation is already committed and readable.
          expect(
            await repository.tickets.findById(event.scope, event.data.ticketId),
          ).not.toBeNull();
          if (ids.length < 3) throw new Error("mail server down");
        },
      },
    });
    const { ticket } = await create();
    expect(ticket.status).toBe("open");
    expect(outbox()).toEqual([{ type: "ticket.created", status: "pending", attempts: 1 }]);

    // Backoff: not due yet.
    expect(await auth.api.sweepHelpdeskOutbox({})).toEqual({ delivered: 0, retrying: 0, dead: 0 });
    fastForward();
    expect((await auth.api.sweepHelpdeskOutbox({})).retrying).toBe(1);
    fastForward();
    expect((await auth.api.sweepHelpdeskOutbox({})).delivered).toBe(1);
    expect(outbox()).toEqual([]);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
  });

  test("an event dies after maxAttempts; an admin sees it without the error and retries it", async () => {
    let broken = true;
    const { auth, headers, create, outbox, fastForward } = await setup({
      outbox: { maxAttempts: 2 },
      hooks: {
        afterTicketCreate: () => {
          if (broken) throw new Error("api key sk-secret rejected");
        },
      },
    });
    await create();
    fastForward();
    expect((await auth.api.sweepHelpdeskOutbox({})).dead).toBe(1);
    fastForward();
    expect((await auth.api.sweepHelpdeskOutbox({})).dead).toBe(0);

    const { items } = await auth.api.listHelpdeskDeadEvents({ query: {}, headers });
    expect(items).toMatchObject([{ type: "ticket.created", attempts: 2 }]);
    expect(JSON.stringify(items)).not.toContain("sk-secret");

    broken = false;
    const eventId = items[0]?.id ?? "";
    await auth.api.retryHelpdeskEvent({ body: { eventId }, headers });
    expect((await auth.api.sweepHelpdeskOutbox({})).delivered).toBe(1);
    expect(outbox()).toEqual([]);
    expect(await codeOf(auth.api.retryHelpdeskEvent({ body: { eventId }, headers }))).toBe(
      "EVENT_NOT_FOUND",
    );
  });

  test("manual dispatch delivers only from the sweep", async () => {
    let calls = 0;
    const { auth, create, outbox } = await setup({
      outbox: { dispatch: "manual" },
      hooks: { afterTicketCreate: () => void calls++ },
    });
    await create();
    expect(calls).toBe(0);
    expect(outbox()).toEqual([{ type: "ticket.created", status: "pending", attempts: 0 }]);
    await auth.api.sweepHelpdeskOutbox({});
    expect(calls).toBe(1);
  });

  test("an event whose worker crashed is picked up once its lease expires", async () => {
    let calls = 0;
    const { auth, create, database, fastForward } = await setup({
      outbox: { dispatch: "manual" },
      hooks: { afterTicketCreate: () => void calls++ },
    });
    await create();
    database.run('UPDATE helpdeskOutbox SET attempts = 1, "availableAt" = ?', [
      new Date(Date.now() + 60_000).toISOString(),
    ]);
    await auth.api.sweepHelpdeskOutbox({});
    expect(calls).toBe(0);
    fastForward();
    await auth.api.sweepHelpdeskOutbox({});
    expect(calls).toBe(1);
  });

  test("a process killed while it delivers loses nothing", async () => {
    const directory = mkdtempSync(join(tmpdir(), "helpdesk-crash-"));
    try {
      const file = join(directory, "crash.db");
      const child = Bun.spawnSync(["bun", join(import.meta.dir, "crash-worker.ts"), file], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect([child.signalCode, child.stdout.toString()]).toEqual(["SIGKILL", "delivering"]);

      const database = new Database(file);
      const received: string[] = [];
      const auth = await createAuth(
        { hooks: { afterTicketCreate: (event) => void received.push(event.data.ticketId) } },
        { database },
      );
      const tickets = database.query("SELECT id FROM helpdeskTicket").all() as { id: string }[];
      expect(tickets).toHaveLength(1);
      // The dead process still holds its lease.
      expect((await auth.api.sweepHelpdeskOutbox({})).delivered).toBe(0);
      database.run('UPDATE helpdeskOutbox SET "availableAt" = ?', [new Date(0).toISOString()]);
      expect((await auth.api.sweepHelpdeskOutbox({})).delivered).toBe(1);
      expect(received).toEqual(tickets.map((ticket) => ticket.id));
      expect(database.query("SELECT * FROM helpdeskOutbox").all()).toEqual([]);
      database.close();
    } finally {
      rmSync(directory, { recursive: true });
    }
  });

  test("an event that kills every worker ends as dead and is delivered no more", async () => {
    let calls = 0;
    const { auth, create, database, outbox, fastForward } = await setup({
      outbox: { dispatch: "manual", maxAttempts: 3 },
      hooks: { afterTicketCreate: () => void calls++ },
    });
    await create();
    // Three workers claimed it and none lived to report back.
    database.run("UPDATE helpdeskOutbox SET attempts = 3");
    fastForward();
    expect(await auth.api.sweepHelpdeskOutbox({})).toEqual({ delivered: 0, retrying: 0, dead: 1 });
    expect(await auth.api.sweepHelpdeskOutbox({})).toEqual({ delivered: 0, retrying: 0, dead: 0 });
    expect(calls).toBe(0);
    expect(outbox()).toEqual([{ type: "ticket.created", status: "dead", attempts: 3 }]);
  });

  test("a delivery that outlives its lease is repeated with the same id, then settles", async () => {
    const ids: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { auth, create, outbox, fastForward } = await setup({
      outbox: { dispatch: "manual" },
      hooks: {
        async afterTicketCreate(event) {
          ids.push(event.id);
          if (ids.length === 1) {
            await gate;
            throw new Error("too late");
          }
        },
      },
    });
    await create();
    const slow = auth.api.sweepHelpdeskOutbox({});
    while (ids.length === 0) await Bun.sleep(1);
    fastForward();
    expect((await auth.api.sweepHelpdeskOutbox({})).delivered).toBe(1);
    // The slow worker fails afterwards. It must not bring the delivered event back.
    release();
    await slow;
    expect(outbox()).toEqual([]);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(1);
  });

  test("a rolled-back operation publishes nothing", async () => {
    const events: string[] = [];
    const { create, database, outbox } = await setup({
      providers: { realtime: { publish: (event) => void events.push(event.type) } },
    });
    database.run(
      "CREATE TRIGGER fail BEFORE INSERT ON helpdeskMessage BEGIN SELECT RAISE(ABORT, 'disk'); END",
    );
    await expect(create()).rejects.toThrow();
    expect(events).toEqual([]);
    expect(outbox()).toEqual([]);
    expect(database.query("SELECT * FROM helpdeskTicket").all()).toEqual([]);
  });

  test("an operation is rolled back if its events cannot be stored", async () => {
    const { create, database } = await setup({ hooks: { afterTicketCreate: () => {} } });
    database.run(
      "CREATE TRIGGER fail BEFORE INSERT ON helpdeskOutbox BEGIN SELECT RAISE(ABORT, 'disk'); END",
    );
    await expect(create()).rejects.toThrow();
    expect(database.query("SELECT * FROM helpdeskTicket").all()).toEqual([]);
  });

  test("uses Better Auth's background task handler when there is one", async () => {
    const tasks: Promise<unknown>[] = [];
    let finish = () => {};
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const auth = await createAuth(
      { agents: { resolveRoles: () => "admin" }, hooks: { afterTicketCreate: () => gate } },
      { advanced: { backgroundTasks: { handler: (task) => void tasks.push(task) } } },
    );
    const { headers } = await signUp(auth);
    const { contact } = await auth.api.createHelpdeskContact({
      body: { email: "c@example.com" },
      headers,
    });
    // Resolves although the hook is still running.
    await auth.api.createHelpdeskTicket({
      body: { contactId: contact.id, subject: "S", body: "B" },
      headers,
    });
    finish();
    await Promise.all(tasks);
    const database = auth.options.database as unknown as Database;
    expect(database.query("SELECT * FROM helpdeskOutbox").all()).toEqual([]);
  });
});
