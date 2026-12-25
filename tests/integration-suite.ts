import { describe, expect, test } from "bun:test";
import { type BetterAuthOptions, betterAuth, type DBAdapter } from "better-auth";
import {
  type Contact,
  type HelpdeskOptions,
  type HelpdeskRepository,
  helpdesk,
} from "../src/index.js";
import { createBetterAuthRepository } from "../src/repositories/better-auth.js";
import { sha256 } from "../src/shared/crypto.js";
import { codeOf, http, respell, signUp } from "./harness.js";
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

    test("one idempotency key in two conversations is two messages", async () => {
      const { auth, headers, create, messages } = await setup();
      const { ticket, conversation } = await create();
      // Of one ticket: nothing but the conversation tells the two apart.
      const second = await auth.api.createHelpdeskConversation({
        body: { ticketId: ticket.id, channel: "phone" },
        headers,
      });
      const send = async (conversationId: string) =>
        (
          await auth.api.sendHelpdeskMessage({
            body: { conversationId, body: "Hi", idempotencyKey: "same-key" },
            headers,
          })
        ).message;
      const sent = [await send(conversation.id), await send(second.id)];
      expect(sent.map(({ conversationId }) => conversationId)).toEqual([
        conversation.id,
        second.id,
      ]);
      expect(sent[0]?.id).not.toBe(sent[1]?.id as string);
      expect((await messages(second.id)).map(({ id }) => id)).toEqual([sent[1]?.id as string]);
      expect((await send(second.id)).id).toBe(sent[1]?.id as string);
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
            number: null,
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

    /** Another customer with tickets, and what it takes to look at them. */
    async function desk() {
      const context = await setup();
      const { auth, headers } = context;
      const { api } = auth;
      const contact = async () =>
        (
          await api.createHelpdeskContact({
            body: { email: `${crypto.randomUUID()}@example.com` },
            headers,
          })
        ).contact;
      const file = (contactId: string) =>
        api.createHelpdeskTicket({ body: { contactId, subject: "S", body: "B" }, headers });
      const count = async (contactId: string) => {
        let total = 0;
        let cursor: string | undefined;
        do {
          const page = await api.listHelpdeskTickets({
            query: { contactId, limit: 100, ...(cursor && { cursor }) },
            headers,
          });
          total += page.items.length;
          cursor = page.nextCursor ?? undefined;
        } while (cursor);
        return total;
      };
      const merge = (sourceId: string, targetId: string) =>
        api.mergeHelpdeskContacts({ body: { sourceId, targetId }, headers });
      return { ...context, api, contact, file, count, merge };
    }
    const outcome = (attempt: Promise<unknown>) =>
      attempt.then(
        () => "ok",
        (error) => error.body?.code ?? String(error),
      );

    test("50 tickets filed at once get 50 different numbers", async () => {
      const { create } = await setup();
      const numbers = (await times(50, () => create())).map(({ ticket }) => Number(ticket.number));
      expect(new Set(numbers).size).toBe(50);
      expect(numbers.every((number) => Number.isInteger(number) && number > 0)).toBe(true);
      // Nothing was rolled back, so nothing is missing in between either.
      expect(Math.max(...numbers) - Math.min(...numbers)).toBe(49);
    });

    test("numbers of scopes that file at the same time are independent", async () => {
      const store = await repository();
      const scopes = await times(4, async () => {
        return { type: "organization", id: crypto.randomUUID() } as const;
      });
      await Promise.all(scopes.map((scope) => store.counters.ensure(scope)));
      const taken = await times(40, async (index) => {
        const scope = scopes[index % 4] as (typeof scopes)[number];
        return `${index % 4}:${await store.transaction((tx) => tx.counters.next(scope))}`;
      });
      const expected = [0, 1, 2, 3].flatMap((s) =>
        Array.from({ length: 10 }, (_, n) => `${s}:${n + 1}`),
      );
      expect(taken.sort()).toEqual(expected.sort());
    });

    test("tickets of 0.0.2 are numbered once, by several processes, while others are filed", async () => {
      const { api, contact, file } = await desk();
      const store = await repository();
      // Leftovers of the repository contract.
      while (!(await api.numberHelpdeskTickets({ body: { limit: 1000 } })).done);
      const { id: contactId } = await contact();
      const scope = { type: "instance", id: "default" } as const;
      const old: string[] = [];
      for (let index = 0; index < 30; index++) {
        const at = new Date(Date.UTC(2020, 0, 1, 0, 0, index));
        const ticket = await store.tickets.create(scope, {
          number: null,
          contactId,
          subject: "Old",
          status: "open",
          priority: "normal",
          assigneeId: null,
          teamId: null,
          version: 1,
          createdAt: at,
          updatedAt: at,
          closedAt: null,
          dedupeKey: crypto.randomUUID(),
        });
        old.push(ticket.id);
      }
      const backfill = async () => {
        let numbered = 0;
        for (;;) {
          const result = await api.numberHelpdeskTickets({ body: { limit: 7 } });
          numbered += result.numbered;
          if (result.done) return numbered;
        }
      };
      const [filed, ...workers] = await Promise.all([
        times(10, () => file(contactId)),
        backfill(),
        backfill(),
        backfill(),
      ]);
      expect(workers.reduce((sum, count) => sum + count, 0)).toBe(30);
      const numbers = [];
      for (const id of old) numbers.push(Number((await store.tickets.findById(scope, id))?.number));
      // In the order in which they were filed.
      expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
      const all = [...numbers, ...filed.map(({ ticket }) => Number(ticket.number))];
      expect(new Set(all).size).toBe(40);
      expect(await api.numberHelpdeskTickets({})).toEqual({ numbered: 0, done: true });
    });

    test("a ticket filed during a merge is never left on the merged contact", async () => {
      const { contact, file, count, merge } = await desk();
      for (let round = 0; round < 5; round++) {
        const [source, target] = [await contact(), await contact()];
        await file(source.id);
        const filing = times(8, () => outcome(file(source.id)));
        const [filed] = await Promise.all([filing, merge(source.id, target.id)]);
        for (const result of filed) expect(["ok", "CONTACT_NOT_FOUND"]).toContain(result);
        expect(await count(source.id)).toBe(0);
        expect(await count(target.id)).toBe(1 + filed.filter((result) => result === "ok").length);
      }
    });

    test("of two opposite merges one wins, and no ticket is lost", async () => {
      const { api, headers, contact, file, count, merge } = await desk();
      for (let round = 0; round < 5; round++) {
        const [a, b] = [await contact(), await contact()];
        await Promise.all([file(a.id), file(b.id)]);
        const results = await Promise.all([outcome(merge(a.id, b.id)), outcome(merge(b.id, a.id))]);
        expect(results.sort()).toEqual(["CONTACT_CONFLICT", "ok"]);
        expect([await count(a.id), await count(b.id)].sort()).toEqual([0, 2]);
        const merged = [];
        for (const { id } of [a, b]) {
          const { mergedIntoId } = await api.getHelpdeskContact({
            query: { contactId: id },
            headers,
          });
          merged.push(mergedIntoId);
        }
        expect(merged.filter(Boolean)).toHaveLength(1);
      }
    });

    /**
     * For a before hook, so after the decision: gives the contact another address in a transaction
     * that is still open when the hook returns. What follows has to wait for it. SQLite has one
     * connection and nothing can overlap, so there the change is complete.
     */
    function changeOnce() {
      const email = `${crypto.randomUUID()}@example.com`;
      let committed: Promise<unknown> | undefined;
      return {
        email,
        committed: () => committed,
        async start({ id, version }: { id: string; version: number }) {
          if (committed) return;
          const store = await repository();
          const written = Promise.withResolvers<void>();
          committed = store.transaction(async (tx) => {
            const patch = { email, identityKey: `email:${email}` };
            const scope = { type: "instance", id: "default" } as const;
            expect(await tx.contacts.update(scope, id, patch, { version })).not.toBeNull();
            written.resolve();
            if (!name.includes("SQLite")) await Bun.sleep(200);
          });
          await (name.includes("SQLite") ? committed : Promise.race([written.promise, committed]));
        },
      };
    }

    // The merge has locked the first contact and waits for the second, or waits for the first.
    for (const role of ["source", "target"] as const) {
      for (const position of ["first", "second"] as const) {
        test(`a merge sees that its ${role}, locked ${position}, has changed while it waited`, async () => {
          const change = changeOnce();
          let changed: Contact | undefined;
          const { auth, headers } = await setup({
            hooks: { beforeContactMerge: () => changed && change.start(changed) },
          });
          const { contact, file, count } = await desk();
          const [first, second] = [await contact(), await contact()].sort((a, b) =>
            a.id < b.id ? -1 : 1,
          ) as [Contact, Contact];
          const other = position === "first" ? second : first;
          changed = position === "first" ? first : second;
          const [source, target] = role === "source" ? [changed, other] : [other, changed];
          await file(source.id);

          const body = { sourceId: source.id, targetId: target.id };
          expect(await outcome(auth.api.mergeHelpdeskContacts({ body, headers }))).toBe(
            "CONTACT_CONFLICT",
          );
          await change.committed();

          const get = (contactId: string) =>
            auth.api.getHelpdeskContact({ query: { contactId }, headers });
          expect((await get(source.id)).mergedIntoId).toBeNull();
          expect((await get(changed.id)).email).toBe(change.email);
          expect([await count(source.id), await count(target.id)]).toEqual([1, 0]);
        });
      }
    }

    test("a merge only happens to the contact that its hook was shown", async () => {
      const shown = new Map<string, string>();
      const { auth, headers } = await setup({
        hooks: { beforeContactMerge: ({ source }) => void shown.set(source.id, source.email) },
      });
      const { contact } = await desk();
      // One after the other: with many at once, the merges wait for connections instead.
      for (let index = 0; index < 60; index++) {
        // Locked in this order, so the source is the one that the merge may have to wait for.
        const [target, source] = [await contact(), await contact()].sort((a, b) =>
          a.id < b.id ? -1 : 1,
        ) as [Contact, Contact];
        await Promise.all([
          Bun.sleep(index % 6).then(() =>
            outcome(
              auth.api.updateHelpdeskContact({
                body: { contactId: source.id, email: `${crypto.randomUUID()}@example.com` },
                headers,
              }),
            ),
          ),
          outcome(
            auth.api.mergeHelpdeskContacts({
              body: { sourceId: source.id, targetId: target.id },
              headers,
            }),
          ),
        ]);
        const now = await auth.api.getHelpdeskContact({ query: { contactId: source.id }, headers });
        if (now.mergedIntoId) expect(now.email).toBe(shown.get(source.id) as string);
      }
    });

    for (const via of ["mail", "form"] as const) {
      test(`a ticket by ${via} stays with its address when the contact gets another one meanwhile`, async () => {
        const change = changeOnce();
        let before: Contact | undefined;
        const { auth, headers } = await setup({
          customers: { allowAnonymous: true },
          hooks: { beforeTicketCreate: () => before && change.start(before) },
        });
        const { contact, count } = await desk();
        before = await contact();
        const input = { email: before.email, subject: "S", body: "B" };
        const created =
          via === "mail"
            ? auth.api.ingestHelpdeskTicket({ body: { ...input, issueAccessToken: true } })
            : auth.api.createHelpdeskCustomerTicket({ body: input });
        const { ticket, accessToken } = await created;
        await change.committed();
        const { contactId } = await auth.api.getHelpdeskTicket({
          query: { ticketId: ticket.id },
          headers,
        });
        const owner = await auth.api.getHelpdeskContact({ query: { contactId }, headers });
        expect([owner.id === before.id, owner.email]).toEqual([false, before.email]);
        expect(await count(before.id)).toBe(0);
        // The token belongs to the sender's own contact, and opens this ticket only.
        const opened = await auth.api.getHelpdeskCustomerTicket({
          query: { ticketId: ticket.id },
          headers: new Headers({ "x-helpdesk-token": accessToken as string }),
        });
        expect(opened.id).toBe(ticket.id);
      });
    }

    test("a customer's replies and a merge do not lose or misplace anything", async () => {
      const { auth, contact, merge, messages, api, headers } = await desk();
      const target = await contact();
      for (let round = 0; round < 5; round++) {
        const { ticket, conversation, accessToken } = await api.ingestHelpdeskTicket({
          body: {
            email: `${crypto.randomUUID()}@example.com`,
            subject: "S",
            body: "B",
            issueAccessToken: true,
          },
        });
        const token = new Headers({ "x-helpdesk-token": accessToken ?? "" });
        const reply = () =>
          outcome(
            auth.api.sendHelpdeskCustomerMessage({
              body: { conversationId: conversation.id, body: "Reply" },
              headers: token,
            }),
          );
        const [replies] = await Promise.all([times(4, reply), merge(ticket.contactId, target.id)]);
        for (const result of replies) {
          expect(["ok", "CONVERSATION_NOT_FOUND", "HELPDESK_UNAUTHORIZED"]).toContain(result);
        }
        const stored = await messages(conversation.id);
        expect(stored).toHaveLength(1 + replies.filter((result) => result === "ok").length);
        // Whoever wrote it stays its author.
        for (const { authorContactId } of stored) expect(authorContactId).toBe(ticket.contactId);
        expect(await reply()).toBe("HELPDESK_UNAUTHORIZED");
        const moved = await api.getHelpdeskTicket({ query: { ticketId: ticket.id }, headers });
        expect(moved.contactId).toBe(target.id);
      }
    });

    test("erasing leaves nothing of 1,000 tickets, nor of messages on their way", async () => {
      const { api, headers, contact, file, count } = await desk();
      const store = await repository();
      const scope = { type: "instance", id: "default" } as const;
      const { id: contactId } = await contact();
      const now = new Date();
      const conversations: string[] = [];
      for (let batch = 0; batch < 20; batch++) {
        await store.transaction(async (tx) => {
          for (let index = 0; index < 50; index++) {
            const ticket = await tx.tickets.create(scope, {
              number: null,
              contactId,
              subject: "S",
              status: "open",
              priority: "normal",
              assigneeId: null,
              teamId: null,
              version: 1,
              createdAt: now,
              updatedAt: now,
              closedAt: null,
              dedupeKey: crypto.randomUUID(),
            });
            const conversation = await tx.conversations.create(scope, {
              ticketId: ticket.id,
              contactId,
              channel: "api",
              createdAt: now,
            });
            await tx.messages.create(scope, {
              conversationId: conversation.id,
              authorType: "contact",
              authorUserId: null,
              authorContactId: contactId,
              visibility: "public",
              body: "B",
              createdAt: now,
              dedupeKey: crypto.randomUUID(),
            });
            conversations.push(conversation.id);
          }
        });
      }
      const { ticket, conversation } = await file(contactId);
      conversations.push(conversation.id);
      const erase = api.deleteHelpdeskContact({ body: { contactId, mode: "erase" }, headers });
      const racing = times(6, (index) =>
        outcome(
          index % 2
            ? api.sendHelpdeskMessage({
                body: { conversationId: conversation.id, body: "Late", visibility: "internal" },
                headers,
              })
            : api
                .createHelpdeskConversation({
                  body: { ticketId: ticket.id, channel: "x" },
                  headers,
                })
                .then(({ id }) => conversations.push(id)),
        ),
      );
      const late = outcome(file(contactId));
      await erase;
      for (const result of await racing) {
        expect(["ok", "CONVERSATION_NOT_FOUND", "TICKET_NOT_FOUND"]).toContain(result);
      }
      expect(["ok", "CONTACT_NOT_FOUND"]).toContain(await late);
      expect(await count(contactId)).toBe(0);
      expect(await store.contacts.findById(scope, contactId)).toBeNull();
      const { adapter } = await instance().$context;
      for (let start = 0; start < conversations.length; start += 100) {
        const ids = conversations.slice(start, start + 100);
        const where = (field: string) => [{ field, operator: "in", value: ids } as const];
        expect(
          await adapter.count({ model: "helpdeskMessage", where: where("conversationId") }),
        ).toBe(0);
        expect(await adapter.count({ model: "helpdeskConversation", where: where("id") })).toBe(0);
      }
    }, 60_000);

    test("erasing waits for a message that is being written, and takes it along", async () => {
      const store = await repository();
      const { contact, file } = await desk();
      const scope = { type: "instance", id: "default" } as const;
      const { id: contactId } = await contact();
      const { ticket, conversation } = await file(contactId);
      const locked = Promise.withResolvers<void>();
      const writing = store.transaction(async (tx) => {
        await tx.tickets.update(scope, ticket.id, {});
        locked.resolve();
        await Bun.sleep(200);
        await tx.messages.create(scope, {
          conversationId: conversation.id,
          authorType: "contact",
          authorUserId: null,
          authorContactId: contactId,
          visibility: "public",
          body: "Late",
          createdAt: new Date(),
          dedupeKey: crypto.randomUUID(),
        });
      });
      await locked.promise;
      await store.transaction((tx) => tx.contacts.erase(scope, contactId));
      await writing;
      const query = { conversationId: conversation.id, limit: 5, order: "asc" } as const;
      expect((await store.messages.list(scope, query)).items).toEqual([]);
    });

    test("erasing locks the tickets before it reads anything", async () => {
      // On MySQL, the first read fixes what all later ones see. A conversation that is committed
      // after it would stay. The order is forced here, so nothing depends on how long things take.
      const { contact, file } = await desk();
      const adapter = (await instance().$context).adapter as unknown as DBAdapter;
      const scope = { type: "instance", id: "default" } as const;
      const { id: contactId } = await contact();
      const { ticket } = await file(contactId);
      const [locked, reached] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      // SQLite has one connection: the erasure begins when the other transaction has ended.
      if (name.includes("SQLite")) reached.resolve();

      const writing = createBetterAuthRepository(adapter).transaction(async (tx) => {
        await tx.tickets.update(scope, ticket.id, {});
        locked.resolve();
        await reached.promise;
        const conversation = await tx.conversations.create(scope, {
          ticketId: ticket.id,
          contactId,
          channel: "late",
          createdAt: new Date(),
        });
        await tx.messages.create(scope, {
          conversationId: conversation.id,
          authorType: "contact",
          authorUserId: null,
          authorContactId: contactId,
          visibility: "public",
          body: "Late",
          createdAt: new Date(),
          dedupeKey: crypto.randomUUID(),
        });
        return conversation.id;
      });

      const erasing = createBetterAuthRepository({
        ...adapter,
        transaction: (work) =>
          adapter.transaction((trx) =>
            work({
              ...trx,
              // The writer goes on as soon as the erasure asks for the lock that the writer holds.
              updateMany(query) {
                if (query.model === "helpdeskTicket") reached.resolve();
                return trx.updateMany(query);
              },
              // Whoever reads without that lock has read before the writer commits.
              async findMany<T>(query: Parameters<typeof trx.findMany>[0]) {
                const rows = await trx.findMany<T>(query);
                reached.resolve();
                await writing;
                return rows;
              },
            }),
          ),
      });
      await locked.promise;
      await erasing.transaction((tx) => tx.contacts.erase(scope, contactId));
      const conversationId = await writing;
      const store = await repository();
      expect(await store.conversations.findById(scope, conversationId)).toBeNull();
      const query = { conversationId, limit: 5, order: "asc" } as const;
      expect((await store.messages.list(scope, query)).items).toEqual([]);
      expect(await store.contacts.findById(scope, contactId)).toBeNull();
    });

    test("deleting a contact covers what 0.0.2 filed for one that was merged into it", async () => {
      // Under a merged contact, as 0.0.2 would leave it: with a token, and a reply on its way.
      const store = await repository();
      const { api, headers, contact, file, merge } = await desk();
      const scope = { type: "instance", id: "default" } as const;
      for (const mode of ["anonymize", "erase"] as const) {
        const [source, target] = [await contact(), await contact()];
        const { ticket } = await file(source.id);
        await merge(source.id, target.id);
        await store.tickets.reassignContact(scope, target.id, source.id);
        const tokenHash = crypto.randomUUID();
        await store.accessTokens.create(scope, {
          tokenHash,
          ticketId: ticket.id,
          contactId: source.id,
          expiresAt: new Date(Date.now() + 60_000),
        });
        const locked = Promise.withResolvers<void>();
        const writing = store.transaction(async (tx) => {
          await tx.tickets.update(scope, ticket.id, {});
          locked.resolve();
          await Bun.sleep(200);
          const conversation = await tx.conversations.create(scope, {
            ticketId: ticket.id,
            contactId: source.id,
            channel: "late",
            createdAt: new Date(),
          });
          await tx.messages.create(scope, {
            conversationId: conversation.id,
            authorType: "contact",
            authorUserId: null,
            authorContactId: source.id,
            visibility: "public",
            body: "Late",
            createdAt: new Date(),
            dedupeKey: crypto.randomUUID(),
          });
          return conversation.id;
        });
        // SQLite has one connection, so nothing can happen in the middle of a transaction.
        await (name.includes("SQLite") ? writing : locked.promise);
        await api.deleteHelpdeskContact({ body: { contactId: target.id, mode }, headers });
        const conversationId = await writing;
        expect(await store.accessTokens.findByHash(tokenHash)).toBeNull();
        const { items } = await store.messages.list(scope, {
          conversationId,
          limit: 5,
          order: "asc",
        });
        const left = mode === "erase" ? 0 : 1;
        expect(items).toHaveLength(left);
        expect(await store.conversations.findById(scope, conversationId)).toEqual(
          left ? expect.anything() : null,
        );
      }
    });

    test("a transaction that lost a deadlock runs again, and its event is stored once", async () => {
      const store = await repository();
      const { contact } = await desk();
      const [a, b] = [await contact(), await contact()];
      const scope = { type: "instance", id: "default" } as const;
      // Each locks one contact, waits, and wants the other one: the order we never use ourselves.
      const both = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let runs = 0;
      const lock = (first: string, second: string, turn: 0 | 1) =>
        store.transaction(async (tx) => {
          runs++;
          await tx.contacts.lock(scope, first);
          both[turn]?.resolve();
          await Promise.race([both[1 - turn]?.promise, Bun.sleep(200)]);
          await tx.contacts.lock(scope, second);
          await tx.outbox.append(scope, {
            event: { type: "ticket.closed", data: { ticketId: first } },
            actor: { type: "agent", id: "u1" },
            occurredAt: new Date(),
            availableAt: new Date("2020-01-01"),
            attempts: 0,
          });
        });
      await Promise.all([lock(a.id, b.id, 0), lock(b.id, a.id, 1)]);
      // SQLite runs one transaction after the other, so there is nothing to repeat.
      expect(runs).toBe(name.includes("SQLite") ? 2 : 3);
      const stored = (await store.outbox.due(new Date(), 100)).filter(
        ({ event }) => event.type === "ticket.closed" && [a.id, b.id].includes(event.data.ticketId),
      );
      expect(stored).toHaveLength(2);
      for (const record of stored) await store.outbox.complete(record);
    });

    describe("a token of an account that changes its address", () => {
      type Helpdesk = Awaited<ReturnType<typeof instance>>;
      const address = () => `${crypto.randomUUID()}@example.com`;

      /** A user with a ticket and a token for it, as a host would put it into a mail. */
      async function holder(options?: HelpdeskOptions) {
        const auth = instance(options);
        const context = await auth.$context;
        // Last: the adapters of Drizzle and Prisma use the tables of the newest instance, and with
        // `repository` there are none of ours.
        const stored = (await instance().$context).adapter;
        const user = await signUp(auth, address());
        const adapter = context.adapter as unknown as DBAdapter;
        const { ticket, conversation } = await auth.api.createHelpdeskCustomerTicket({
          body: { subject: "S", body: "B" },
          headers: user.headers,
        });
        const ticketId = ticket.id;
        const issue = async () =>
          (await auth.api.issueHelpdeskAccessToken({ body: { ticketId } })).accessToken;
        const token = await issue();
        const open = async (key = token) =>
          http(auth, "GET", `/helpdesk/customer/ticket/get?ticketId=${ticketId}`, {
            headers: new Headers({ "x-helpdesk-token": key }),
          });
        const read = async (key = token) => (await open(key)).status;
        const send = (body: string) =>
          http(auth, "POST", "/helpdesk/customer/message/send", {
            headers: new Headers({ "x-helpdesk-token": token }),
            body: { conversationId: conversation.id, body },
          });
        const messages = async () =>
          (
            await auth.api.listHelpdeskMessages({
              query: { conversationId: conversation.id },
              headers: user.headers,
            })
          ).items
            .map(({ body }) => body)
            .sort();
        /** Not through Better Auth, so that no hook runs. */
        const directly = (email: string) =>
          adapter.update({
            model: "user",
            where: [{ field: "id", value: user.id }],
            update: { email },
          });
        const tokens = () =>
          stored.count({
            model: "helpdeskAccessToken",
            where: [{ field: "ticketId", value: ticketId }],
          });
        const contact = async () => {
          const { contactId } = await auth.api.getHelpdeskTicket({
            query: { ticketId },
            headers: user.headers,
          });
          return auth.api.getHelpdeskContact({ query: { contactId }, headers: user.headers });
        };
        expect([await read(), await tokens()]).toEqual([200, 1]);
        return {
          auth: auth as Helpdesk,
          adapter,
          context,
          user,
          ticketId,
          conversationId: conversation.id,
          token,
          issue,
          open,
          read,
          send,
          messages,
          directly,
          tokens,
          contact,
        };
      }

      for (const way of ["/change-email", "updateUser"] as const) {
        test(`ends with ${way}, and the contact follows`, async () => {
          const { auth, context, user, issue, read, tokens, contact } = await holder();
          const email = address();
          if (way === "updateUser") await context.internalAdapter.updateUser(user.id, { email });
          else {
            const { status } = await http(auth, "POST", way, {
              headers: user.headers,
              body: { newEmail: email },
            });
            expect(status).toBe(200);
          }
          expect([await read(), await tokens()]).toEqual([401, 0]);
          expect((await contact()).email).toBe(email);
          expect(await read(await issue())).toBe(200);
          // Their session still shows them their tickets.
          const own = await auth.api.listHelpdeskCustomerTickets({ headers: user.headers });
          expect(own.items).toHaveLength(1);
        });
      }

      test("stays valid for the new address when a ticket is filed with the old one meanwhile", async () => {
        let meanwhile: (() => Promise<unknown>) | undefined;
        const { auth, context, user, issue, read, contact } = await holder({
          customers: {
            canSubmit: async () => {
              const change = meanwhile;
              meanwhile = undefined;
              await change?.();
              return true;
            },
          },
        });
        const email = address();
        let next = "";
        meanwhile = async () => {
          await context.internalAdapter.updateUser(user.id, { email });
          next = await issue();
        };
        await auth.api.createHelpdeskCustomerTicket({
          body: { subject: "Second", body: "B" },
          headers: user.headers,
        });
        expect([(await contact()).email, await read(next), await read()]).toEqual([
          email,
          200,
          401,
        ]);
      });

      /** Something that happens once, at an exact moment of a request that is under way. */
      async function interrupted() {
        const store = await repository();
        const steps: Partial<
          Record<
            "token found" | "before contact" | "contact found" | "before write" | "before deletion",
            () => unknown
          >
        > = {};
        const reach = async (step: keyof typeof steps) => {
          const run = steps[step];
          delete steps[step];
          await run?.();
        };
        const tampered: HelpdeskRepository = {
          ...store,
          accessTokens: {
            ...store.accessTokens,
            findByHash: async (hash) => {
              const found = await store.accessTokens.findByHash(hash);
              await reach("token found");
              return found;
            },
          },
          contacts: {
            ...store.contacts,
            findOrCreate: async (...input) => {
              await reach("before contact");
              const found = await store.contacts.findOrCreate(...input);
              await reach("contact found");
              return found;
            },
          },
          transaction: async (work) => {
            await reach("before write");
            return store.transaction((tx) =>
              work({
                ...tx,
                accessTokens: {
                  ...tx.accessTokens,
                  deleteByContact: async (...input) => {
                    await reach("before deletion");
                    return tx.accessTokens.deleteByContact(...input);
                  },
                },
              }),
            );
          },
        };
        const it = await holder({ repository: tampered, customers: { canSubmit: () => true } });
        const file = () =>
          it.auth.api.createHelpdeskCustomerTicket({
            body: { subject: "Next", body: "B" },
            headers: it.user.headers,
          });
        return { ...it, steps, file };
      }

      test("opens nothing while a new ticket takes over an address that changed long ago", async () => {
        const { directly, steps, file, read } = await interrupted();
        await directly(address());
        expect(await read()).toBe(401);
        steps["token found"] = file;
        expect(await read()).toBe(401);
        expect(steps).toEqual({});
      });

      test("stays valid whenever the address changes while a ticket is filed", async () => {
        const { context, user, issue, steps, file, read, contact } = await interrupted();
        for (const step of ["before contact", "contact found"] as const) {
          const email = address();
          let next = "";
          steps[step] = async () => {
            await context.internalAdapter.updateUser(user.id, { email });
            next = await issue();
          };
          await file();
          expect([step, (await contact()).email, await read(next)]).toEqual([step, email, 200]);
        }
      });

      test("does not keep a ticket from taking over the name when it is issued meanwhile", async () => {
        const { adapter, user, issue, steps, file, read, contact } = await interrupted();
        await adapter.update({
          model: "user",
          where: [{ field: "id", value: user.id }],
          update: { email: address(), name: "New name" },
        });
        let next = "";
        steps["contact found"] = async () => {
          next = await issue();
        };
        await file();
        expect([(await contact()).name, await read(next)]).toEqual(["New name", 200]);
      });

      test("stays valid for the new address when two requests take it over at once", async () => {
        const { context, user, issue, steps, read, contact } = await interrupted();
        // The first one holds the contact, so the second one waits, and issues its token afterwards.
        // Without the lock, the first would delete that token and then find out that it is late.
        const reached = Promise.withResolvers<void>();
        const issuing = reached.promise.then(issue);
        steps["before deletion"] = async () => {
          reached.resolve();
          await Promise.race([issuing, Bun.sleep(300)]);
        };
        const email = address();
        await context.internalAdapter.updateUser(user.id, { email });
        expect(steps).toEqual({});
        expect([await read(await issuing), (await contact()).email]).toEqual([200, email]);
      });

      test("the contact follows an account that gets its old address back at once", async () => {
        const { context, directly, user, steps, file, contact } = await interrupted();
        const { email } = await contact();
        const back = () => context.internalAdapter.updateUser(user.id, { email });
        steps["before write"] = back;
        await context.internalAdapter.updateUser(user.id, { email: address() });
        expect((await contact()).email).toBe(email);

        await directly(address());
        steps["before write"] = back;
        await file();
        expect((await contact()).email).toBe(email);
        expect(steps).toEqual({});
      });

      test("does not get the first answer to a repeated message once it has ended", async () => {
        let meanwhile: (() => Promise<unknown>) | undefined;
        const { auth, context, user, token, conversationId } = await holder({
          hooks: {
            beforeMessageSend: async () => {
              const change = meanwhile;
              meanwhile = undefined;
              await change?.();
            },
          },
        });
        const send = async () =>
          (
            await http(auth, "POST", "/helpdesk/customer/message/send", {
              headers: new Headers({ "x-helpdesk-token": token }),
              body: { conversationId, body: "Once", idempotencyKey: "repeated-key" },
            })
          ).status;
        const answers: number[] = [];
        meanwhile = async () => {
          answers.push(await send(), await send());
          await context.internalAdapter.updateUser(user.id, { email: address() });
        };
        answers.push(await send());
        expect(answers).toEqual([200, 200, 401]);
      });

      test("ends at once if the row is changed without a hook, and is removed later", async () => {
        const first = await holder();
        await first.directly(address());
        expect([await first.read(), await first.tokens()]).toEqual([401, 1]);
        // By the next token,
        const next = await first.issue();
        expect([await first.read(), await first.read(next), await first.tokens()]).toEqual([
          401, 200, 1,
        ]);
        // or the next ticket.
        const email = address();
        await first.directly(email);
        await first.auth.api.createHelpdeskCustomerTicket({
          body: { subject: "S", body: "B" },
          headers: first.user.headers,
        });
        expect([await first.read(next), await first.tokens()]).toEqual([401, 0]);
        expect((await first.contact()).email).toBe(email);
      });

      test("opens nothing for a request that began after the change", async () => {
        const { context, directly, user, read } = await holder();
        for (const change of [
          (email: string) => context.internalAdapter.updateUser(user.id, { email }),
          directly,
        ]) {
          let changed = false;
          const late: number[] = [];
          const reader = async () => {
            for (let left = 5; left > 0; ) {
              const began = changed;
              const status = await read();
              if (!began) continue;
              late.push(status);
              left--;
            }
          };
          const readers = times(6, reader);
          await Bun.sleep(10);
          await change(address());
          changed = true;
          await readers;
          expect(new Set(late)).toEqual(new Set([401]));
        }
      });

      for (const way of ["address", "revocation", "deletion"] as const) {
        test(`writes nothing if it ended during the hook of a message: ${way}`, async () => {
          let meanwhile = async (): Promise<unknown> => null;
          const it = await holder({
            hooks: { beforeMessageSend: async () => void (await meanwhile()) },
          });
          expect((await it.send("before")).status).toBe(200);
          const { version } = await it.auth.api.getHelpdeskTicket({
            query: { ticketId: it.ticketId },
            headers: it.user.headers,
          });
          const { id: contactId } = await it.contact();
          meanwhile = () =>
            way === "address"
              ? it.directly(address())
              : way === "revocation"
                ? it.auth.api.revokeHelpdeskAccessTokens({ body: { ticketId: it.ticketId } })
                : it.auth.api.deleteHelpdeskContact({
                    body: { contactId, mode: "anonymize" },
                    headers: it.user.headers,
                  });
          const { status, json } = await it.send("late");
          expect([status, json.code]).toEqual([401, "HELPDESK_UNAUTHORIZED"]);
          expect(await it.messages()).toEqual(["B", "before"]);
          const after = await it.auth.api.getHelpdeskTicket({
            query: { ticketId: it.ticketId },
            headers: it.user.headers,
          });
          expect(after.version).toBe(version);
        });
      }

      test("ends too if it is being issued while the address changes", async () => {
        const { context, user, ticketId, contact, open } = await holder();
        const store = await repository();
        const scope = { type: "instance", id: "default" } as const;
        const { id: contactId } = await contact();
        const token = crypto.randomUUID();
        const locked = Promise.withResolvers<void>();
        // As `issueHelpdeskAccessToken` does after it has read the old address.
        const issuing = store.transaction(async (tx) => {
          await tx.contacts.lock(scope, contactId);
          await tx.accessTokens.create(scope, {
            tokenHash: await sha256(token),
            ticketId,
            contactId,
            expiresAt: new Date(Date.now() + 60_000),
          });
          locked.resolve();
          if (!name.includes("SQLite")) await Bun.sleep(100);
        });
        await (name.includes("SQLite") ? issuing : locked.promise);
        await context.internalAdapter.updateUser(user.id, { email: address() });
        await issuing;
        expect(await store.accessTokens.findByHash(await sha256(token))).toBeNull();
        expect((await open(token)).status).toBe(401);
      });

      test("opens nothing for a contact that was anonymized, even if it is left behind", async () => {
        const { auth, user, ticketId, contact, open } = await holder();
        const { id: contactId } = await contact();
        const body = { contactId, mode: "anonymize" } as const;
        await auth.api.deleteHelpdeskContact({ body, headers: user.headers });
        const token = crypto.randomUUID();
        const store = await repository();
        await store.accessTokens.create(
          { type: "instance", id: "default" },
          {
            tokenHash: await sha256(token),
            ticketId,
            contactId,
            expiresAt: new Date(Date.now() + 60_000),
          },
        );
        expect((await open(token)).status).toBe(401);
      });

      test("stays if only the name changes, or the spelling of the address", async () => {
        const { context, directly, user, read, tokens } = await holder();
        await context.internalAdapter.updateUser(user.id, { name: "Renamed" });
        await directly(user.email.toUpperCase());
        expect([await read(), await tokens()]).toEqual([200, 1]);
      });

      test("opens nothing while the account cannot be read, or is not there", async () => {
        const { context, issue, open, send, messages } = await holder();
        const { adapter } = context;
        const { findOne } = adapter;
        const accounts = (answer: () => Promise<null>) => {
          adapter.findOne = ((query: { model: string }) =>
            query.model === "user"
              ? answer()
              : findOne(query as never)) as unknown as typeof findOne;
        };
        try {
          accounts(() => Promise.reject(new Error("database gone")));
          for (const { status, text } of [await open(), await send("late")]) {
            expect(status).toBe(500);
            expect(text).not.toContain("ticket");
          }
          expect(await codeOf(issue())).toContain("database gone");
          accounts(() => Promise.resolve(null));
          expect([(await open()).status, (await send("late")).status]).toEqual([401, 401]);
          expect(await codeOf(issue())).toBe("CONTACT_NOT_FOUND");
        } finally {
          adapter.findOne = findOne;
        }
        expect([(await open()).status, await messages()]).toEqual([200, ["B"]]);
      });

      test("is found in every scope, also with more contacts than fit on a page", async () => {
        const store = await repository();
        const { contacts } = store;
        const { context, user } = await holder();
        const email = user.email;
        const add = (id: string, userId: string | null) =>
          contacts.findOrCreate(
            { type: "organization", id },
            {
              email,
              emailVerified: false,
              name: null,
              userId,
              identityKey: `test:${crypto.randomUUID()}`,
              createdAt: new Date(),
            },
          );
        const other = await signUp(instance(), address());
        await add("not-theirs", other.id);
        await add("nobody", null);
        const scopes = Array.from({ length: 120 }, (_, index) => `scope-${index}`);
        for (const id of scopes) await add(id, user.id);
        const found = (await contacts.listByUser?.(user.id)) ?? [];
        expect(found.map(({ scope }) => scope.id).sort()).toEqual(["default", ...scopes].sort());
        for (const { scope, contact } of found) {
          expect(await contacts.findById(scope, contact.id)).toEqual(contact);
        }
        const now = address();
        await context.internalAdapter.updateUser(user.id, { email: now });
        const after = (await contacts.listByUser?.(user.id)) ?? [];
        expect([after.length, ...new Set(after.map(({ contact }) => contact.email))]).toEqual([
          121,
          now,
        ]);
      });

      test("does not come back when the account is deleted, and a visitor's stays", async () => {
        for (const move of [false, true]) {
          const { context, adapter, user, directly, read, issue, tokens } = await holder();
          if (move) await directly(address());
          const where = [{ field: "id", value: user.id }];
          // By SQL, a foreign key takes the user off the contact. No hook runs.
          if (move) await adapter.delete({ model: "user", where });
          else await context.internalAdapter.deleteUser(user.id);
          await (await repository()).forgetUser(user.id);
          expect([await tokens(), await read()]).toEqual([1, 401]);
          expect(await codeOf(issue())).toBe("CONTACT_NOT_FOUND");
        }
        // Unless an agent says whose tickets they are now, as docs/SECURITY.md describes.
        const gone = await holder();
        const { id: sourceId } = await gone.contact();
        const agent = await signUp(gone.auth, address());
        await gone.context.internalAdapter.deleteUser(gone.user.id);
        const { contact } = await gone.auth.api.createHelpdeskContact({
          body: { email: gone.user.email },
          headers: agent.headers,
        });
        await gone.auth.api.mergeHelpdeskContacts({
          body: { sourceId, targetId: contact.id },
          headers: agent.headers,
        });
        expect([await gone.read(await gone.issue()), await gone.read()]).toEqual([200, 401]);

        const { api } = instance({ customers: { allowAnonymous: true } });
        const { ticket, accessToken } = await api.createHelpdeskCustomerTicket({
          body: { email: address(), subject: "S", body: "B" },
        });
        const query = { ticketId: ticket.id };
        const next = await api.issueHelpdeskAccessToken({ body: query });
        for (const token of [accessToken, next.accessToken]) {
          const headers = new Headers({ "x-helpdesk-token": token ?? "" });
          expect((await api.getHelpdeskCustomerTicket({ query, headers })).id).toBe(ticket.id);
        }
      });

      test("ends, and the contact ends up right, although two changes overlap", async () => {
        const [middle, last] = [address(), address()];
        let overlap = async () => {};
        const own = await repository();
        const it = await holder({
          repository: {
            ...own,
            transaction: async (work) => {
              const now = overlap;
              overlap = async () => {};
              await now();
              return own.transaction(work);
            },
          },
        });
        const { user, context, read } = it;
        overlap = async () => {
          // Better Auth's second change, with its hook, while the first one's hook is at work.
          await context.internalAdapter.updateUser(user.id, { email: last, emailVerified: true });
          // And somebody who had read the account in between.
          const found = (await own.contacts.listByUser?.(user.id)) ?? [];
          for (const { scope, contact } of found) {
            await own.contacts.update(scope, contact.id, { email: middle }, contact);
          }
        };
        await context.internalAdapter.updateUser(user.id, { email: middle });
        expect(await read()).toBe(401);
        expect(await it.contact()).toMatchObject({ email: last, emailVerified: true });
      });

      test("ends too with a repository that cannot list the contacts of a user", async () => {
        const { contacts, ...own } = await repository();
        const { listByUser: _, ...old } = contacts;
        const { context, user, auth, read, tokens, issue } = await holder({
          repository: { ...own, contacts: old },
        });
        await context.internalAdapter.updateUser(user.id, { email: address() });
        // By the check alone.
        expect([await read(), await tokens()]).toEqual([401, 1]);
        await auth.api.createHelpdeskCustomerTicket({
          body: { subject: "S", body: "B" },
          headers: user.headers,
        });
        expect(await tokens()).toBe(0);
        expect(await read(await issue())).toBe(200);
      });
    });

    test("a user who is deleted while they get a ticket does not stay on it", async () => {
      let meanwhile = async () => {};
      const auth = instance({ hooks: { beforeTicketUpdate: () => meanwhile() } });
      const { headers } = await signUp(auth, `${crypto.randomUUID()}@example.com`);
      const leaver = await signUp(auth, `${crypto.randomUUID()}@example.com`);
      const { ticket } = await auth.api.ingestHelpdeskTicket({
        body: { email: "a@example.com", subject: "S", body: "B" },
      });
      const { internalAdapter } = await auth.$context;
      meanwhile = () => internalAdapter.deleteUser(leaver.id);
      const body = { ticketId: ticket.id, assigneeId: leaver.id };
      const assigned = auth.api.assignHelpdeskTicket({ body, headers });
      expect(await outcome(assigned)).toBe("INVALID_ASSIGNEE");
      const query = { ticketId: ticket.id };
      expect((await auth.api.getHelpdeskTicket({ query, headers })).assigneeId).toBeNull();
    });

    for (const key of [undefined, "same-key"]) {
      const title = `an agent who is deleted while they file a ticket does not stay on it, key: ${key}`;
      test(title, async () => {
        let meanwhile = async () => {};
        const auth = instance({
          agents: {
            resolveRoles: ({ user }) => (user.name === "restricted" ? "restricted" : "admin"),
          },
          hooks: { beforeTicketCreate: () => meanwhile() },
        });
        const { headers } = await signUp(auth, `${crypto.randomUUID()}@example.com`);
        const leaver = await signUp(auth, `restricted@${crypto.randomUUID()}.example.com`);
        const { ticket } = await auth.api.ingestHelpdeskTicket({
          body: { email: `${crypto.randomUUID()}@example.com`, subject: "S", body: "B" },
        });
        const { contactId, id: ticketId } = ticket;
        // They may only file for a contact they can see.
        await auth.api.assignHelpdeskTicket({ body: { ticketId, assigneeId: leaver.id }, headers });
        const { internalAdapter } = await auth.$context;
        const file = (idempotencyKey?: string) =>
          auth.api.createHelpdeskTicket({
            body: {
              contactId,
              subject: "Late",
              body: "B",
              ...(idempotencyKey && { idempotencyKey }),
            },
            headers: leaver.headers,
          });
        expect((await file()).ticket.assigneeId).toBe(leaver.id);
        meanwhile = () => internalAdapter.deleteUser(leaver.id);
        expect(await outcome(file(key))).toBe("INVALID_ASSIGNEE");
        const { items } = await auth.api.listHelpdeskTickets({ query: { contactId }, headers });
        expect(items.map(({ assigneeId }) => assigneeId)).toEqual(items.map(() => null));
      });
    }

    test.if(respell("a", name, generateId) !== null)(
      "another spelling of an id does the same as the stored one",
      async () => {
        const { api, headers, contact, file, merge, count } = await desk();
        const { id: assigneeId } = await signUp(instance(), `${crypto.randomUUID()}@example.com`);
        const other = (id: string) => String(respell(String(id), name, generateId));
        const [source, target] = [await contact(), await contact()];
        const { ticket } = await file(other(target.id));
        expect(ticket.contactId).toBe(target.id);
        const assigned = await api.assignHelpdeskTicket({
          body: { ticketId: ticket.id, assigneeId: other(assigneeId) },
          headers,
        });
        expect(String(assigned.assigneeId)).toBe(String(assigneeId));
        await merge(source.id, target.id);
        await api.deleteHelpdeskContact({
          body: { contactId: other(target.id), mode: "anonymize" },
          headers,
        });
        const store = await repository();
        const scope = { type: "instance", id: "default" } as const;
        expect(await store.contacts.findById(scope, source.id)).toMatchObject({ email: "" });
        await api.deleteHelpdeskContact({
          body: { contactId: other(target.id), mode: "erase" },
          headers,
        });
        expect(await store.contacts.findById(scope, source.id)).toBeNull();
        expect(await count(target.id)).toBe(0);
      },
    );

    test("a deleted user is no longer assigned to anything", async () => {
      const { auth, api, headers, create } = await desk();
      const leaver = await signUp(auth, `${crypto.randomUUID()}@example.com`);
      const { ticket, conversation } = await create();
      await api.assignHelpdeskTicket({
        body: { ticketId: ticket.id, assigneeId: leaver.id },
        headers,
      });
      await api.sendHelpdeskMessage({
        body: { conversationId: conversation.id, body: "Bye" },
        headers: leaver.headers,
      });
      const mine = await api.createHelpdeskCustomerTicket({
        body: { subject: "Mine", body: "B" },
        headers: leaver.headers,
      });
      const { internalAdapter } = await auth.$context;
      await internalAdapter.deleteUser(leaver.id);
      const query = { ticketId: ticket.id };
      expect((await api.getHelpdeskTicket({ query, headers })).assigneeId).toBeNull();
      const { items } = await api.listHelpdeskMessages({
        query: { conversationId: conversation.id },
        headers,
      });
      expect(items.map(({ body, authorUserId }) => [body, authorUserId])).toContainEqual([
        "Bye",
        null,
      ]);
      const kept = await api.getHelpdeskTicket({ query: { ticketId: mine.ticket.id }, headers });
      const contact = await api.getHelpdeskContact({
        query: { contactId: kept.contactId },
        headers,
      });
      expect(contact.userId).toBeNull();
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
