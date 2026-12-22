import { describe, expect, test } from "bun:test";
import { type BetterAuthOptions, betterAuth, type DBAdapter } from "better-auth";
import { type HelpdeskOptions, type HelpdeskRepository, helpdesk } from "../src/index.js";
import { createBetterAuthRepository } from "../src/repositories/better-auth.js";
import { codeOf, signUp } from "./harness.js";
import { integrationOptions } from "./integration-options.js";
import { repositoryContract } from "./repository-contract.js";

/** What must hold on a real database server, where requests truly run at the same time. */
export function integrationSuite(
  name: string,
  database: BetterAuthOptions["database"],
  generateId?: "uuid" | "serial",
) {
  const instance = (options?: HelpdeskOptions) =>
    betterAuth(integrationOptions(database, options, generateId));
  const repository = async () =>
    createBetterAuthRepository((await instance().$context).adapter as unknown as DBAdapter);
  const times = <T>(count: number, run: (index: number) => Promise<T>) =>
    Promise.all(Array.from({ length: count }, (_, index) => run(index)));

  repositoryContract(name, repository);

  describe(`integration: ${name}`, () => {
    async function setup(options?: HelpdeskOptions) {
      const auth = instance(options);
      const { headers } = await signUp(auth, `${crypto.randomUUID()}@example.com`);
      const { contact } = await auth.api.createHelpdeskContact({
        body: { email: "c@example.com" },
        headers,
      });
      const create = (idempotencyKey?: string) =>
        auth.api.createHelpdeskTicket({
          body: {
            contactId: contact.id,
            subject: "S",
            body: "B",
            ...(idempotencyKey && { idempotencyKey }),
          },
          headers,
        });
      const messages = async (conversationId: string) =>
        (await auth.api.listHelpdeskMessages({ query: { conversationId, limit: 100 }, headers }))
          .items;
      return { auth, headers, contact, create, messages };
    }

    test("racing requests with one idempotency key create one ticket and one message", async () => {
      const { auth, headers, create, messages } = await setup();
      for (const round of [1, 2, 3]) {
        const results = await times(8, () => create(`same-key-${round}`));
        expect(new Set(results.map((result) => result.ticket.id)).size).toBe(1);
        const conversationId = results[0]?.conversation.id as string;
        expect(await messages(conversationId)).toHaveLength(1);

        const sent = await times(8, () =>
          auth.api.sendHelpdeskMessage({
            body: { conversationId, body: "Hi", idempotencyKey: `same-key-${round}` },
            headers,
          }),
        );
        expect(new Set(sent.map((result) => result.message.id)).size).toBe(1);
        expect(await messages(conversationId)).toHaveLength(2);
      }
    });

    test("concurrent messages are all stored", async () => {
      const { auth, headers, create, messages } = await setup();
      const { ticket, conversation } = await create();
      await times(8, (index) =>
        auth.api.sendHelpdeskMessage({
          body: { conversationId: conversation.id, body: `Message ${index}` },
          headers,
        }),
      );
      expect(await messages(conversation.id)).toHaveLength(9);
      const { version } = await auth.api.getHelpdeskTicket({
        query: { ticketId: ticket.id },
        headers,
      });
      expect(version).toBe(ticket.version + 8);
    });

    test("of concurrent edits to one version, one wins and the others are told", async () => {
      const { auth, headers, create } = await setup();
      const { ticket } = await create();
      const outcomes = await times(8, (index) =>
        auth.api
          .updateHelpdeskTicket({
            body: { ticketId: ticket.id, subject: `Edit ${index}`, expectedVersion: 1 },
            headers,
          })
          .then(
            () => "won",
            (error) => error.body?.code ?? String(error),
          ),
      );
      expect(outcomes.sort()).toEqual([...Array(7).fill("TICKET_CONFLICT"), "won"]);
    });

    test("workers that sweep at the same time share the events between them", async () => {
      const delivered: string[] = [];
      const { auth, create } = await setup({
        outbox: { dispatch: "manual" },
        hooks: {
          async afterTicketCreate(event) {
            await Bun.sleep(5);
            delivered.push(event.id);
          },
        },
      });
      // Leftovers of the repository contract.
      while ((await auth.api.sweepHelpdeskOutbox({})).delivered > 0);
      await times(20, () => create());
      const sweeps = await times(4, () => auth.api.sweepHelpdeskOutbox({}));
      expect(sweeps.reduce((sum, sweep) => sum + sweep.delivered, 0)).toBe(20);
      expect(sweeps.every((sweep) => sweep.retrying === 0 && sweep.dead === 0)).toBe(true);
      expect(delivered).toHaveLength(20);
      expect(new Set(delivered).size).toBe(20);
    });

    test("a client pages through a bulk import that gave every ticket the same time", async () => {
      const { auth, headers, contact } = await setup();
      const store = await repository();
      const time = new Date("2026-01-01T00:00:00.000Z");
      const expected = await times(230, async (index) => {
        const ticket = await store.tickets.create(
          { type: "instance", id: "default" },
          {
            contactId: contact.id,
            subject: `Imported ${index}`,
            status: "open",
            priority: "normal",
            assigneeId: null,
            teamId: null,
            version: 1,
            createdAt: time,
            updatedAt: time,
            closedAt: null,
            dedupeKey: crypto.randomUUID(),
          },
        );
        return ticket.id;
      });
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await auth.api.listHelpdeskTickets({
          query: { contactId: contact.id, limit: 100, ...(cursor && { cursor }) },
          headers,
        });
        ids.push(...page.items.filter((t) => t.subject.startsWith("Imp")).map((t) => t.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(ids).toHaveLength(230);
      expect(ids.sort()).toEqual(expected.sort());
    });

    test("a change is rolled back if its event cannot be stored", async () => {
      const store = await repository();
      const broken: HelpdeskRepository = {
        ...store,
        transaction: (work) =>
          store.transaction((tx) =>
            work({
              ...tx,
              outbox: { ...tx.outbox, append: () => Promise.reject(new Error("disk")) },
            }),
          ),
      };
      const { headers, contact, create } = await setup();
      const { ticket } = await create();
      const options = integrationOptions(
        database,
        { repository: broken, hooks: { afterTicketUpdate() {} } },
        generateId,
      );
      // A custom repository removes our tables from the schema, but this one still needs them.
      const tables = { id: "tables", schema: helpdesk().schema };
      const auth = betterAuth({ ...options, plugins: [...options.plugins, tables] });
      const update = auth.api.updateHelpdeskTicket({
        body: { ticketId: ticket.id, subject: "Lost" },
        headers,
      });
      await expect(update).rejects.toThrow("disk");
      expect(await store.tickets.findById({ type: "instance", id: "default" }, ticket.id)).toEqual(
        ticket,
      );
      expect(ticket.contactId).toBe(contact.id);
    });

    test("no input of a client becomes a database error", async () => {
      const { auth, headers, create } = await setup();
      const { conversation } = await create();
      const { message } = await auth.api.sendHelpdeskMessage({
        body: { conversationId: conversation.id, body: "a\u0000b" },
        headers,
      });
      expect(message.body).toBe("ab");

      const known = ["VALIDATION_ERROR", "TICKET_NOT_FOUND", "EVENT_NOT_FOUND", "INVALID_ASSIGNEE"];
      const { ticket } = await create();
      for (const id of ["nope", "a\u0000b", "1.5", "-1", "99999999999999"]) {
        const { api } = auth;
        expect(known).toContain(
          await codeOf(api.getHelpdeskTicket({ query: { ticketId: id }, headers })),
        );
        expect(known).toContain(
          await codeOf(api.retryHelpdeskEvent({ body: { eventId: id }, headers })),
        );
        expect(known).toContain(
          await codeOf(
            api.assignHelpdeskTicket({ body: { ticketId: ticket.id, assigneeId: id }, headers }),
          ),
        );
        const filtered = await api.listHelpdeskTickets({ query: { contactId: id }, headers }).then(
          ({ items }) => items.length,
          (error) => error.body?.code ?? String(error),
        );
        expect([0, "VALIDATION_ERROR"]).toContain(filtered);
        const cursor = btoa(encodeURIComponent(JSON.stringify(["updatedAt:desc", id, 1e12])));
        const paged = await api.listHelpdeskTickets({ query: { cursor }, headers }).then(
          ({ items }) => items.length,
          (error) => error.body?.code ?? String(error),
        );
        expect([0, "INVALID_CURSOR"]).toContain(paged);
      }
    });
  });
}
