import { beforeAll, describe, expect, test } from "bun:test";
import type { HelpdeskRepository, HelpdeskScope } from "../src/index.js";

const A: HelpdeskScope = { type: "organization", id: "tenant-a" };
const B: HelpdeskScope = { type: "organization", id: "tenant-b" };
/** Not the epoch: MySQL's TIMESTAMP starts one second after it. */
const LONG_AGO = new Date("2020-01-01T00:00:00.000Z");

/** What every `HelpdeskRepository` must do. Run it against your own implementation. */
export function repositoryContract(
  name: string,
  create: () => Promise<HelpdeskRepository>,
  { uniqueConstraints = true }: { uniqueConstraints?: boolean } = {},
) {
  describe(`repository contract: ${name}`, () => {
    let repo: HelpdeskRepository;
    beforeAll(async () => {
      repo = await create();
    });

    let sequence = 0;
    const contactIn = async (scope: HelpdeskScope) => {
      const email = `contact${++sequence}@example.com`;
      const { contact } = await repo.contacts.findOrCreate(scope, {
        identityKey: `email:${email}`,
        email,
        emailVerified: false,
        name: null,
        userId: null,
        createdAt: new Date(),
      });
      return contact;
    };
    const ticketIn = async (scope: HelpdeskScope, at = new Date(), store = repo) => {
      const contact = await contactIn(scope);
      return store.tickets.create(scope, {
        contactId: contact.id,
        subject: `Ticket ${++sequence}`,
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
    };
    const messageIn = async (
      scope: HelpdeskScope,
      conversationId: string,
      visibility: "public" | "internal" = "public",
    ) =>
      repo.messages.create(scope, {
        conversationId,
        authorType: "contact",
        authorUserId: null,
        authorContactId: null,
        visibility,
        body: "Hello",
        createdAt: new Date(),
        dedupeKey: crypto.randomUUID(),
      });
    const byNewest = { limit: 50, sortBy: "createdAt", order: "desc" } as const;

    test("round-trips a ticket without storage-only columns", async () => {
      const created = await ticketIn(A, new Date("2026-01-02T03:04:05.678Z"));
      const found = await repo.tickets.findById(A, created.id);
      expect(found).toEqual(created);
      expect(found?.createdAt).toEqual(new Date("2026-01-02T03:04:05.678Z"));
      expect(Object.keys(created)).not.toContain("scopeKey");
      expect(Object.keys(created)).not.toContain("dedupeKey");
    });

    test("another scope can neither read nor write any record", async () => {
      const ticket = await ticketIn(A);
      const conversation = await repo.conversations.create(A, {
        ticketId: ticket.id,
        contactId: ticket.contactId,
        channel: "api",
        createdAt: new Date(),
      });
      await messageIn(A, conversation.id);
      await repo.accessTokens.create(A, {
        tokenHash: "scope-hash",
        ticketId: ticket.id,
        contactId: ticket.contactId,
        expiresAt: new Date(Date.now() + 60_000),
      });

      expect(await repo.tickets.findById(B, ticket.id)).toBeNull();
      expect(await repo.tickets.update(B, ticket.id, { subject: "stolen" })).toBeNull();
      expect((await repo.tickets.list(B, byNewest)).items).toEqual([]);
      expect(await repo.contacts.findById(B, ticket.contactId)).toBeNull();
      expect((await repo.contacts.list(B, { limit: 50 })).items).toEqual([]);
      expect(await repo.conversations.findById(B, conversation.id)).toBeNull();
      expect((await repo.conversations.listByTicket(B, ticket.id, { limit: 5 })).items).toEqual([]);
      const messages = { conversationId: conversation.id, limit: 5, order: "asc" } as const;
      expect((await repo.messages.list(B, messages)).items).toEqual([]);
      await repo.accessTokens.deleteByTicket(B, ticket.id);
      await repo.purge(B);

      expect((await repo.tickets.findById(A, ticket.id))?.subject).toBe(ticket.subject);
      expect((await repo.messages.list(A, messages)).items).toHaveLength(1);
      expect((await repo.accessTokens.findByHash("scope-hash"))?.scope).toEqual(A);
    });

    test("update applies the patch once and increments the version", async () => {
      const ticket = await ticketIn(A);
      const closedAt = new Date("2026-02-03T00:00:00.000Z");
      const updated = await repo.tickets.update(A, ticket.id, { status: "closed", closedAt });
      expect(updated).toMatchObject({ status: "closed", version: 2, closedAt });
      const reopened = await repo.tickets.update(A, ticket.id, { status: "open", closedAt: null });
      expect(reopened).toMatchObject({ status: "open", version: 3, closedAt: null });
    });

    test("update honours its guards", async () => {
      const ticket = await ticketIn(A);
      expect(await repo.tickets.update(A, ticket.id, { subject: "x" }, { version: 9 })).toBeNull();
      await repo.tickets.update(A, ticket.id, { status: "closed" });
      expect(
        await repo.tickets.update(A, ticket.id, { subject: "x" }, { status: "open" }),
      ).toBeNull();
      expect((await repo.tickets.findById(A, ticket.id))?.subject).toBe(ticket.subject);
    });

    test("of concurrent updates to one version, exactly one wins", async () => {
      const ticket = await ticketIn(A);
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          repo.tickets.update(A, ticket.id, { subject: `writer ${i}` }, { version: 1 }),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await repo.tickets.findById(A, ticket.id))?.version).toBe(2);
    });

    test("filters tickets", async () => {
      const scope: HelpdeskScope = { type: "organization", id: "filters" };
      const open = await ticketIn(scope);
      const closed = await ticketIn(scope);
      await repo.tickets.update(scope, closed.id, { status: "closed", priority: "urgent" });
      const ids = async (filter: object) =>
        (await repo.tickets.list(scope, { ...byNewest, ...filter })).items.map((t) => t.id).sort();
      expect(await ids({ status: ["closed"] })).toEqual([closed.id]);
      expect(await ids({ status: ["open", "closed"] })).toEqual([open.id, closed.id].sort());
      expect(await ids({ priority: ["urgent"] })).toEqual([closed.id]);
      expect(await ids({ assigneeId: null })).toEqual([open.id, closed.id].sort());
      expect(await ids({ contactId: open.contactId })).toEqual([open.id]);
    });

    for (const order of ["asc", "desc"] as const) {
      test(`pages through equal timestamps without gaps or repeats (${order})`, async () => {
        const scope: HelpdeskScope = { type: "organization", id: `pages-${order}` };
        const times = [1, 2, 2, 2, 2, 2, 3].map((s) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)));
        const expected = new Set<string>();
        for (const time of times) expected.add((await ticketIn(scope, time)).id);

        const seen: { id: string; createdAt: Date }[] = [];
        let cursor: string | undefined;
        do {
          const query = { limit: 2, sortBy: "createdAt", order } as const;
          const page = await repo.tickets.list(scope, { ...query, ...(cursor && { cursor }) });
          expect(page.items.length).toBeLessThanOrEqual(2);
          seen.push(...page.items);
          cursor = page.nextCursor ?? undefined;
        } while (cursor);

        expect(seen).toHaveLength(times.length);
        expect(new Set(seen.map((t) => t.id))).toEqual(expected);
        const sorted = seen.map((t) => t.createdAt.getTime());
        expect(sorted).toEqual([...sorted].sort((a, b) => (order === "asc" ? a - b : b - a)));
      });
    }

    /** Reads a whole list page by page. `between` runs after the first page. */
    const readAll = async (
      scope: HelpdeskScope,
      query: { limit: number; order: "asc" | "desc" },
      between?: () => Promise<unknown>,
    ) => {
      const ids: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await repo.tickets.list(scope, {
          ...query,
          sortBy: "createdAt",
          ...(cursor && { cursor }),
        });
        ids.push(...page.items.map((ticket) => ticket.id));
        cursor = page.nextCursor ?? undefined;
        if (cursor && ids.length === query.limit) await between?.();
      } while (cursor);
      return ids;
    };

    test("pages through a bulk import that gave every ticket the same timestamp", async () => {
      const scope: HelpdeskScope = { type: "organization", id: "bulk" };
      const time = new Date("2026-01-01T00:00:00.000Z");
      const expected: string[] = [(await ticketIn(scope, new Date(time.getTime() - 1))).id];
      for (let i = 0; i < 230; i++) expected.push((await ticketIn(scope, time)).id);
      expected.push((await ticketIn(scope, new Date(time.getTime() + 1))).id);
      for (const order of ["asc", "desc"] as const) {
        for (const limit of [100, 7]) {
          const ids = await readAll(scope, { limit, order });
          expect(ids).toHaveLength(expected.length);
          expect([...ids].sort()).toEqual([...expected].sort());
          expect(ids[0]).toBe(expected.at(order === "asc" ? 0 : -1) as string);
          // The same question has the same answer, whatever the page size.
          expect(await readAll(scope, { limit, order })).toEqual(ids);
        }
      }
    }, 30_000);

    test("tickets that arrive while a client is paging displace nothing", async () => {
      const scope: HelpdeskScope = { type: "organization", id: "arrivals" };
      const at = (second: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, second));
      const before: string[] = [];
      for (const second of [1, 2, 2, 2, 2, 3]) {
        before.push((await ticketIn(scope, at(second))).id);
      }
      const ids = await readAll(scope, { limit: 3, order: "desc" }, async () => {
        for (const second of [1, 2, 2, 2, 4]) await ticketIn(scope, at(second));
      });
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.filter((id) => before.includes(id)).sort()).toEqual([...before].sort());
    });

    test("refuses cursors that are malformed, out of range or of another sort order", async () => {
      const scope: HelpdeskScope = { type: "organization", id: "cursors" };
      for (let i = 0; i < 2; i++) await ticketIn(scope);
      const list = (cursor: string) =>
        repo.tickets.list(scope, { limit: 1, sortBy: "createdAt", order: "asc", cursor });
      const { nextCursor } = await repo.tickets.list(scope, {
        limit: 1,
        sortBy: "createdAt",
        order: "asc",
      });
      expect((await list(nextCursor as string)).items).toHaveLength(1);
      const [tag, id, time] = JSON.parse(decodeURIComponent(atob(nextCursor as string)));
      const forge = (...value: unknown[]) => btoa(encodeURIComponent(JSON.stringify(value)));
      for (const cursor of [
        "%%%",
        forge(),
        forge("updatedAt:asc", id, time),
        forge(tag, id, "x"),
        forge(tag, id),
        forge(tag, 5, time),
        // What 0.0.1 issued, for one item and for several of one timestamp.
        forge(tag, time, id),
        forge(tag, time, id, "another"),
        // Beyond what the date types of PostgreSQL and MySQL can hold.
        forge(tag, id, 8.64e15),
        forge(tag, id, -8.64e15),
      ]) {
        await expect(list(cursor)).rejects.toMatchObject({ code: "INVALID_CURSOR" });
      }
    });

    test("takes a made-up cursor as a position, and only within the scope and the filters", async () => {
      const scope: HelpdeskScope = { type: "organization", id: "made-up" };
      const time = new Date("2026-01-01T00:00:00.000Z");
      const mine = await ticketIn(scope, time);
      const later = await ticketIn(scope, new Date(time.getTime() + 1000));
      const foreign = await ticketIn({ type: "organization", id: "made-up-too" }, time);
      const list = async (id: string, at: number, contactId?: string) => {
        const cursor = btoa(encodeURIComponent(JSON.stringify(["createdAt:asc", id, at])));
        const query = { limit: 10, sortBy: "createdAt", order: "asc", cursor } as const;
        const page = await repo.tickets.list(scope, { ...query, ...(contactId && { contactId }) });
        return page.items.map((ticket) => ticket.id);
      };
      // Another tenant's id and time are a position like any other.
      for (const id of [foreign.id, later.id]) {
        expect(await list(id, time.getTime() - 1)).toEqual([mine.id, later.id]);
        expect(await list(id, time.getTime() - 1, foreign.contactId)).toEqual([]);
        expect(await list(id, time.getTime() + 1)).toEqual([later.id]);
        expect(await list(id, time.getTime() + 1000 + 1)).toEqual([]);
      }
      expect(await list(foreign.id, time.getTime())).not.toContain(foreign.id);
    });

    test("lists messages by visibility", async () => {
      const ticket = await ticketIn(A);
      const conversation = await repo.conversations.create(A, {
        ticketId: ticket.id,
        contactId: ticket.contactId,
        channel: "api",
        createdAt: new Date(),
      });
      await messageIn(A, conversation.id, "internal");
      const visible = await messageIn(A, conversation.id);
      const query = { conversationId: conversation.id, limit: 10, order: "asc" } as const;
      expect((await repo.messages.list(A, query)).items).toHaveLength(2);
      expect((await repo.messages.list(A, { ...query, visibility: "public" })).items).toEqual([
        visible,
      ]);
    });

    test.if(uniqueConstraints)("concurrent findOrCreate yields one contact", async () => {
      const input = {
        identityKey: "email:race@example.com",
        email: "race@example.com",
        emailVerified: false,
        name: null,
        userId: null,
        createdAt: new Date(),
      };
      const results = await Promise.all(
        Array.from({ length: 5 }, () => repo.contacts.findOrCreate(A, input)),
      );
      expect(new Set(results.map((r) => r.contact.id)).size).toBe(1);
      expect(results.filter((r) => r.created)).toHaveLength(1);
      // The same identity in another scope is another contact.
      expect((await repo.contacts.findOrCreate(B, input)).created).toBe(true);
    });

    test("a contact is only updated within its scope", async () => {
      const contact = await contactIn(A);
      const patch = { email: "new@example.com", emailVerified: true, name: "New" };
      expect(await repo.contacts.update(B, contact.id, patch)).toBeNull();
      expect(await repo.contacts.findById(A, contact.id)).toEqual(contact);
      expect(await repo.contacts.update(A, contact.id, patch)).toEqual({ ...contact, ...patch });
      expect(await repo.contacts.findById(A, contact.id)).toEqual({ ...contact, ...patch });
    });

    test("a failed transaction leaves nothing behind", async () => {
      expect(repo.capabilities.transactions).toBe(true);
      const scope: HelpdeskScope = { type: "organization", id: "rollback" };
      const contact = await contactIn(scope);
      const attempt = repo.transaction(async (tx) => {
        await tx.tickets.create(scope, {
          contactId: contact.id,
          subject: "Doomed",
          status: "open",
          priority: "normal",
          assigneeId: null,
          teamId: null,
          version: 1,
          createdAt: new Date(),
          updatedAt: new Date(),
          closedAt: null,
          dedupeKey: crypto.randomUUID(),
        });
        throw new Error("abort");
      });
      await expect(attempt).rejects.toThrow("abort");
      expect((await repo.tickets.list(scope, byNewest)).items).toEqual([]);
    });

    describe("outbox", () => {
      const append = (scope: HelpdeskScope, availableAt = LONG_AGO) =>
        repo.outbox.append(scope, {
          event: { type: "ticket.closed", data: { ticketId: "t1" } },
          actor: { type: "agent", id: "u1" },
          occurredAt: new Date("2026-01-01T00:00:00.000Z"),
          availableAt,
          attempts: 0,
        });
      const isDue = async (id: string, now = new Date()) =>
        (await repo.outbox.due(now, 100)).some((record) => record.event.id === id);

      test("round-trips an event", async () => {
        const { event } = await append(A);
        const stored = (await repo.outbox.due(new Date(), 100)).find(
          (r) => r.event.id === event.id,
        );
        expect(stored).toEqual({
          attempts: 0,
          event: {
            id: event.id,
            type: "ticket.closed",
            scope: A,
            actor: { type: "agent", id: "u1" },
            occurredAt: new Date("2026-01-01T00:00:00.000Z"),
            data: { ticketId: "t1" },
          },
        });
        if (stored) await repo.outbox.complete(stored);
        expect(await isDue(event.id)).toBe(false);
      });

      test("only one of several workers claims a record, and the lease hides it", async () => {
        const record = await append(A);
        const lease = new Date(Date.now() + 60_000);
        const claims = await Promise.all(
          Array.from({ length: 5 }, () => repo.outbox.claim(record, lease)),
        );
        expect(claims.filter(Boolean)).toHaveLength(1);
        expect(await isDue(record.event.id)).toBe(false);
        expect(await isDue(record.event.id, new Date(Date.now() + 120_000))).toBe(true);
      });

      test("a worker that lost its lease cannot fail the record", async () => {
        const stale = await append(A);
        await repo.outbox.claim(stale, LONG_AGO);
        await repo.outbox.fail(stale, { status: "dead", availableAt: new Date(), error: "late" });
        expect(await isDue(stale.event.id)).toBe(true);
      });

      test("a delivery error is stored whatever its text", async () => {
        const record = await append(A);
        const error = `\u0000${"漢".repeat(2000)}`;
        await repo.outbox.fail(record, { status: "dead", availableAt: LONG_AGO, error });
        expect(await repo.outbox.retry(A, record.event.id, LONG_AGO)).toBe(true);
      });

      test("dead records are listed and retried only within their scope", async () => {
        const record = await append(A);
        await repo.outbox.fail(record, { status: "dead", availableAt: LONG_AGO, error: "x" });
        const { id } = record.event;
        const deadIn = async (scope: HelpdeskScope) =>
          (await repo.outbox.listDead(scope, { limit: 50 })).items.some((r) => r.event.id === id);
        expect(await isDue(id)).toBe(false);
        expect(await deadIn(A)).toBe(true);
        expect(await deadIn(B)).toBe(false);
        expect(await repo.outbox.retry(B, id, LONG_AGO)).toBe(false);
        expect(await repo.outbox.retry(A, id, LONG_AGO)).toBe(true);
        expect(await isDue(id)).toBe(true);
      });
    });

    test("purge empties one scope only", async () => {
      const doomed: HelpdeskScope = { type: "organization", id: "purge" };
      const kept = await ticketIn(A);
      await ticketIn(doomed);
      await repo.transaction((tx) => tx.purge(doomed));
      expect((await repo.tickets.list(doomed, byNewest)).items).toEqual([]);
      expect((await repo.contacts.list(doomed, { limit: 50 })).items).toEqual([]);
      expect(await repo.tickets.findById(A, kept.id)).not.toBeNull();
    });
  });
}
