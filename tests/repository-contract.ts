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
  {
    uniqueConstraints = true,
    late = "either",
  }: {
    uniqueConstraints?: boolean;
    /** What `contacts.erase` does with a ticket that is not in its list. Both are correct. */
    late?: "deleted" | "refused" | "either";
  } = {},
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
    const ticketIn = async (scope: HelpdeskScope, at = new Date(), owner?: string) => {
      const contactId = owner ?? (await contactIn(scope)).id;
      return repo.tickets.create(scope, {
        number: null,
        contactId,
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
      const guard = { version: contact.version };
      expect(await repo.contacts.update(B, contact.id, patch, guard)).toBeNull();
      expect(await repo.contacts.lock(B, contact.id)).toBeNull();
      expect(await repo.contacts.anonymize(B, contact.id, new Date())).toBeNull();
      expect(await repo.contacts.erase(B, contact.id)).toBeNull();
      expect(await repo.contacts.findById(A, contact.id)).toEqual(contact);
      const updated = { ...contact, ...patch, version: contact.version + 1 };
      expect(await repo.contacts.update(A, contact.id, patch, guard)).toEqual(updated);
      expect(await repo.contacts.findById(A, contact.id)).toEqual(updated);
    });

    test("a contact is only locked while it is what the guard says", async () => {
      const identityKey = crypto.randomUUID();
      const input = {
        identityKey,
        email: "guarded@example.com",
        emailVerified: false,
        name: null,
        userId: null,
        createdAt: new Date(),
      };
      const { contact } = await repo.contacts.findOrCreate(A, input);
      const { id, version } = contact;
      expect(await repo.contacts.lock(A, id, { version, identityKey })).toEqual(contact);
      expect(await repo.contacts.lock(A, id, { version: version + 1 })).toBeNull();
      expect(await repo.contacts.lock(A, id, { identityKey: "another" })).toBeNull();
      expect(await repo.contacts.lock(B, id, { version, identityKey })).toBeNull();
      // The same conditions, but it only says whether.
      expect(await repo.contacts.hold?.(A, id, { version, identityKey })).toBe(true);
      expect(await repo.contacts.hold?.(A, id, { version: version + 1 })).toBe(false);
      expect(await repo.contacts.hold?.(A, id, { identityKey: "another" })).toBe(false);
      expect(await repo.contacts.hold?.(B, id, { version, identityKey })).toBe(false);
      expect(await repo.contacts.findById(A, id)).toEqual(await repo.contacts.lock(A, id));
      // It locks, and changes nothing.
      expect(await repo.contacts.findById(A, id)).toEqual(contact);
    });

    test("of concurrent updates to one version of a contact, exactly one wins", async () => {
      const { id, version } = await contactIn(A);
      // Filing a ticket must not look like a change of the contact.
      expect((await repo.contacts.lock(A, id))?.version).toBe(version);
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          repo.contacts.update(A, id, { name: `writer ${i}` }, { version }),
        ),
      );
      expect(results.filter(Boolean)).toHaveLength(1);
      expect((await repo.contacts.findById(A, id))?.version).toBe(version + 1);
    });

    test("ticket guards compare the owner, the agent and the team, also with nobody", async () => {
      const ticket = await ticketIn(A);
      const attempt = (guard: object) => repo.tickets.update(A, ticket.id, {}, guard);
      expect(await attempt({ assigneeId: null, teamId: null })).toMatchObject({ version: 2 });
      expect(await attempt({ contactId: ticket.contactId })).toMatchObject({ version: 3 });
      expect(await attempt({ contactId: (await contactIn(A)).id })).toBeNull();
      expect(await attempt({ teamId: "team-1" })).toBeNull();
      await repo.tickets.update(A, ticket.id, { teamId: "team-1" });
      expect(await attempt({ teamId: null })).toBeNull();
      expect(await attempt({ assigneeId: null, teamId: "team-1" })).toMatchObject({ version: 5 });
    });

    test("`within` narrows every filter and no filter widens it", async () => {
      const scope: HelpdeskScope = { type: "organization", id: "within" };
      const free = await ticketIn(scope);
      const [red, blue] = [await ticketIn(scope), await ticketIn(scope)];
      await repo.tickets.update(scope, red.id, { teamId: "red" });
      await repo.tickets.update(scope, blue.id, { teamId: "blue" });
      const ids = async (query: object) =>
        (await repo.tickets.list(scope, { ...byNewest, ...query })).items.map((t) => t.id).sort();
      expect(await ids({ within: { teamIds: ["red"] } })).toEqual([red.id]);
      expect(await ids({ within: { teamIds: ["red", "blue"] } })).toEqual([red.id, blue.id].sort());
      expect(await ids({ within: { teamIds: [] } })).toEqual([]);
      expect(await ids({ within: { teamIds: ["red"] }, teamId: "blue" })).toEqual([]);
      expect(await ids({ within: { teamIds: ["red"] }, contactId: blue.contactId })).toEqual([]);
      expect(await ids({ within: { unassigned: true } })).toEqual([free.id]);
      expect(await ids({ within: { unassigned: true }, teamId: "red" })).toEqual([]);
      expect(await ids({ within: { assigneeId: free.contactId }, assigneeId: null })).toEqual([]);
      const mine = { type: "organization", id: "within-too" } as const;
      expect(
        (await repo.tickets.list(mine, { ...byNewest, within: { teamIds: ["red"] } })).items,
      ).toEqual([]);
    });

    describe("ticket numbers", () => {
      const next = (scope: HelpdeskScope) => repo.transaction((tx) => tx.counters.next(scope));

      test("a counter starts at 1, is created once, and belongs to one scope", async () => {
        const one: HelpdeskScope = { type: "organization", id: "count-one" };
        const two: HelpdeskScope = { type: "organization", id: "count-two" };
        expect(await next(one)).toBeNull();
        await Promise.all(Array.from({ length: 5 }, () => repo.counters.ensure(one)));
        await repo.counters.ensure(two);
        const numbers = await Promise.all(Array.from({ length: 10 }, () => next(one)));
        expect(numbers.map(Number).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
        expect(await next(two)).toBe(1);
        await repo.counters.ensure(one);
        expect(await next(one)).toBe(11);
      });

      test("a number is found in its scope only, and given once", async () => {
        const ticket = await ticketIn(A);
        expect(ticket.number).toBeNull();
        expect(await repo.tickets.assignNumber(B, ticket.id, 7001)).toBe(false);
        expect(await repo.tickets.assignNumber(A, ticket.id, 7001)).toBe(true);
        expect(await repo.tickets.assignNumber(A, ticket.id, 7002)).toBe(false);
        const found = await repo.tickets.findByNumber(A, 7001);
        expect(found).toEqual({ ...ticket, number: 7001 });
        expect(await repo.tickets.findByNumber(B, 7001)).toBeNull();
        expect(await repo.tickets.findByNumber(A, 7002)).toBeNull();
      });

      test.if(uniqueConstraints)("the database refuses a number twice in one scope", async () => {
        const [a, b, other] = [await ticketIn(A), await ticketIn(A), await ticketIn(B)];
        await repo.tickets.assignNumber(A, a.id, 7100);
        await expect(repo.tickets.assignNumber(A, b.id, 7100)).rejects.toThrow();
        expect(await repo.tickets.assignNumber(B, other.id, 7100)).toBe(true);
      });

      test("lists tickets without a number, oldest first", async () => {
        const scope: HelpdeskScope = { type: "organization", id: "unnumbered" };
        const at = (ms: number) => new Date(Date.UTC(2021, 0, 1, 0, 0, 0, ms));
        const newer = await ticketIn(scope, at(5));
        const older = await ticketIn(scope, at(1));
        const found = (await repo.tickets.listUnnumbered(1000)).filter(
          (t) => t.scope.id === scope.id,
        );
        expect(found.map(({ id }) => id)).toEqual([older.id, newer.id]);
        expect(await repo.tickets.listUnnumbered(1)).toHaveLength(1);
      });
    });

    describe("contact lifecycle", () => {
      const messageBy = async (scope: HelpdeskScope, ticket: { id: string; contactId: string }) => {
        const conversation = await repo.conversations.create(scope, {
          ticketId: ticket.id,
          contactId: ticket.contactId,
          channel: "api",
          createdAt: new Date(),
        });
        const message = await repo.messages.create(scope, {
          conversationId: conversation.id,
          authorType: "contact",
          authorUserId: null,
          authorContactId: ticket.contactId,
          visibility: "public",
          body: "Hello",
          createdAt: new Date(),
          dedupeKey: crypto.randomUUID(),
        });
        return { conversation, message };
      };
      const tokenFor = async (scope: HelpdeskScope, ticket: { id: string; contactId: string }) => {
        const tokenHash = crypto.randomUUID();
        await repo.accessTokens.create(scope, {
          tokenHash,
          ticketId: ticket.id,
          contactId: ticket.contactId,
          expiresAt: new Date(Date.now() + 60_000),
        });
        return tokenHash;
      };

      test("a merged contact frees its identity, and tombstones never form a chain", async () => {
        const scope: HelpdeskScope = { type: "organization", id: "tombstones" };
        const input = {
          identityKey: "email:first",
          email: "first@example.com",
          emailVerified: false,
          name: null,
          userId: null,
          createdAt: new Date(),
        };
        const { contact: a } = await repo.contacts.findOrCreate(scope, input);
        const [b, c] = [await contactIn(scope), await contactIn(scope)];
        const now = new Date();
        await repo.contacts.markMerged(scope, a.id, b.id, now);
        expect(await repo.contacts.lock(scope, a.id)).toBeNull();
        expect(await repo.contacts.hold?.(scope, a.id)).toBe(false);
        expect(await repo.contacts.update(scope, a.id, { name: "x" }, { version: 0 })).toBeNull();
        expect(await repo.contacts.anonymize(scope, a.id, now)).toBeNull();
        expect(await repo.contacts.erase(scope, a.id)).toBeNull();
        await repo.contacts.markMerged(scope, b.id, c.id, now);

        const merged = await repo.contacts.list(scope, { limit: 50, mergedIntoId: c.id });
        expect(merged.items.map(({ id }) => id).sort()).toEqual([a.id, b.id].sort());
        expect((await repo.contacts.list(scope, { limit: 50, mergedIntoId: b.id })).items).toEqual(
          [],
        );
        expect((await repo.contacts.list(scope, { limit: 50 })).items.map(({ id }) => id)).toEqual([
          c.id,
        ]);
        expect(await repo.contacts.findByIdentityKey(scope, "email:first")).toBeNull();
        expect((await repo.contacts.findOrCreate(scope, input)).created).toBe(true);
      });

      test("moving tickets changes their owner and nothing else", async () => {
        const [from, to] = [await contactIn(A), await contactIn(A)];
        const ticket = await ticketIn(A, LONG_AGO, from.id);
        const bystander = await ticketIn(A);
        const { conversation, message } = await messageBy(A, ticket);
        await repo.tickets.reassignContact(B, from.id, to.id);
        expect(await repo.tickets.findById(A, ticket.id)).toEqual(ticket);
        await repo.tickets.reassignContact(A, from.id, to.id);
        expect(await repo.tickets.findById(A, ticket.id)).toEqual({ ...ticket, contactId: to.id });
        expect(await repo.tickets.findById(A, bystander.id)).toEqual(bystander);
        expect(await repo.conversations.findById(A, conversation.id)).toEqual(conversation);
        const query = { conversationId: conversation.id, limit: 5, order: "asc" } as const;
        expect((await repo.messages.list(A, query)).items).toEqual([message]);
      });

      test("anonymizing removes the identity, also of merged contacts, and keeps the rest", async () => {
        const [old, contact] = [await contactIn(A), await contactIn(A)];
        const ticket = await ticketIn(A, LONG_AGO, contact.id);
        await repo.contacts.markMerged(A, old.id, contact.id, new Date());
        expect(await repo.contacts.anonymize(A, contact.id, new Date())).toBe(1);
        expect(await repo.contacts.anonymize(A, contact.id, new Date())).toBeNull();
        for (const id of [old.id, contact.id]) {
          const found = await repo.contacts.findById(A, id);
          expect(found).toMatchObject({ email: "", name: null, userId: null });
          expect(found?.deletedAt).toBeInstanceOf(Date);
        }
        expect(await repo.tickets.findById(A, ticket.id)).toEqual(ticket);
        expect((await repo.contacts.list(A, { limit: 50, email: contact.email })).items).toEqual(
          [],
        );
        expect(await repo.contacts.lock(A, contact.id)).toBeNull();
      });

      test("erasing removes everything of the contact and nothing of others", async () => {
        const scope: HelpdeskScope = { type: "organization", id: "erase" };
        const [old, contact] = [await contactIn(scope), await contactIn(scope)];
        const moved = await ticketIn(scope, LONG_AGO, old.id);
        const { conversation, message } = await messageBy(scope, moved);
        await repo.tickets.reassignContact(scope, old.id, contact.id);
        await repo.contacts.markMerged(scope, old.id, contact.id, new Date());
        const tokens = [
          await tokenFor(scope, moved),
          await tokenFor(scope, { ...moved, contactId: contact.id }),
        ];
        const kept = await ticketIn(scope);
        const theirs = await messageBy(scope, kept);
        const theirToken = await tokenFor(scope, kept);

        expect(await repo.transaction((tx) => tx.contacts.erase(scope, contact.id))).toBe(1);
        expect(await repo.contacts.findById(scope, contact.id)).toBeNull();
        expect(await repo.contacts.findById(scope, old.id)).toBeNull();
        expect(await repo.tickets.findById(scope, moved.id)).toBeNull();
        expect(await repo.conversations.findById(scope, conversation.id)).toBeNull();
        const inThread = (conversationId: string) =>
          repo.messages.list(scope, { conversationId, limit: 5, order: "asc" });
        expect((await inThread(message.conversationId)).items).toEqual([]);
        for (const token of tokens) expect(await repo.accessTokens.findByHash(token)).toBeNull();

        expect(await repo.tickets.findById(scope, kept.id)).toEqual(kept);
        expect((await inThread(theirs.conversation.id)).items).toHaveLength(1);
        expect(await repo.accessTokens.findByHash(theirToken)).not.toBeNull();
      });

      // With `hold` and `idsByContact`, nobody moves the tickets of merged contacts before an erasure.
      test("erasing covers what is still with a merged contact, and tickets it was not told about", async () => {
        if (!repo.contacts.hold || !repo.tickets.idsByContact) return;
        const scope: HelpdeskScope = { type: "organization", id: "erase-merged" };
        // Which ones it is told about: both, only one of them, or none.
        for (const told of ["both", "contact", "merged", "none"]) {
          const [old, contact] = [await contactIn(scope), await contactIn(scope)];
          await repo.contacts.markMerged(scope, old.id, contact.id, new Date());
          const tickets = [
            await ticketIn(scope, LONG_AGO, old.id),
            await ticketIn(scope, LONG_AGO, contact.id),
          ];
          const threads = [];
          const tokens = [];
          for (const ticket of tickets) {
            threads.push(await messageBy(scope, ticket));
            tokens.push(await tokenFor(scope, ticket));
          }
          const kept = await ticketIn(scope);
          const ids: string[] = [];
          for (const { id } of [contact, old]) {
            ids.push(...((await repo.tickets.idsByContact?.(scope, id)) ?? []));
          }
          expect(ids.sort()).toEqual(tickets.map(({ id }) => id).sort());

          const [merged = "", own = ""] = tickets.map(({ id }) => id);
          const list = { both: ids, contact: [own], merged: [merged], none: [] }[told];
          // A rollback takes all of it back, whatever was known.
          let answer = 0;
          const attempt = repo.transaction(async (tx) => {
            answer = (await tx.contacts.erase(scope, contact.id, list)) ?? 0;
            throw new Error("rolled back");
          });
          await expect(attempt).rejects.toThrow("rolled back");
          if (told === "both") expect(answer).toBe(1);
          else
            expect(late === "either" ? [1, -1] : [late === "deleted" ? 1 : -1]).toContain(answer);
          for (const [k, { id }] of tickets.entries()) {
            expect(await repo.tickets.findById(scope, id)).toEqual(tickets[k] ?? null);
            const { conversation, message } = threads[k] ?? {};
            const conversationId = conversation?.id ?? "";
            expect(await repo.conversations.findById(scope, conversationId)).toEqual(
              conversation ?? null,
            );
            const query = { conversationId, limit: 5, order: "asc" } as const;
            expect((await repo.messages.list(scope, query)).items).toEqual(
              message ? [message] : [],
            );
            expect(await repo.accessTokens.findByHash(tokens[k] ?? "")).not.toBeNull();
          }
          // Whoever refuses is asked again, with a new list.
          const next = answer === -1 ? ids : list;
          expect(await repo.transaction((tx) => tx.contacts.erase(scope, contact.id, next))).toBe(
            1,
          );
          for (const { id } of [old, contact]) {
            expect(await repo.contacts.findById(scope, id)).toBeNull();
          }
          for (const { id } of tickets) expect(await repo.tickets.findById(scope, id)).toBeNull();
          for (const { conversation } of threads) {
            expect(await repo.conversations.findById(scope, conversation.id)).toBeNull();
            const query = { conversationId: conversation.id, limit: 5, order: "asc" } as const;
            expect((await repo.messages.list(scope, query)).items).toEqual([]);
          }
          for (const token of tokens) expect(await repo.accessTokens.findByHash(token)).toBeNull();
          expect(await repo.tickets.findById(scope, kept.id)).toEqual(kept);
        }
      });

      test("ids of another scope change nothing", async () => {
        const scope: HelpdeskScope = { type: "organization", id: "victim" };
        const [old, contact] = [await contactIn(scope), await contactIn(scope)];
        const target = await contactIn(scope);
        await repo.contacts.markMerged(scope, old.id, contact.id, LONG_AGO);
        const ticket = await ticketIn(scope, LONG_AGO, contact.id);
        const leftover = await ticketIn(scope, LONG_AGO, old.id);
        const { conversation, message } = await messageBy(scope, ticket);
        const tokens = [await tokenFor(scope, ticket), await tokenFor(scope, leftover)];
        const all = async () => ({
          contacts: [
            await repo.contacts.findById(scope, old.id),
            await repo.contacts.findById(scope, contact.id),
            await repo.contacts.findById(scope, target.id),
          ],
          tickets: [
            await repo.tickets.findById(scope, ticket.id),
            await repo.tickets.findById(scope, leftover.id),
          ],
          conversation: await repo.conversations.findById(scope, conversation.id),
          message: await repo.messages.list(scope, {
            conversationId: message.conversationId,
            limit: 5,
            order: "asc",
          }),
          tokens: [
            await repo.accessTokens.findByHash(tokens[0] ?? ""),
            await repo.accessTokens.findByHash(tokens[1] ?? ""),
          ],
        });
        const before = await all();
        expect(JSON.stringify(before)).not.toContain("null,null");
        const ids = [ticket.id, leftover.id];
        const now = new Date();
        const intruder = await contactIn(B);
        expect(await repo.contacts.erase(B, contact.id)).toBeNull();
        expect(await repo.contacts.erase(B, contact.id, ids)).toBeNull();
        // Knowing none of them.
        if (repo.contacts.hold) {
          expect(await repo.contacts.erase(B, contact.id, [])).toBeNull();
          const own = await contactIn(B);
          expect(await repo.contacts.erase(B, own.id, [])).toBe(0);
        }
        expect(await repo.contacts.anonymize(B, contact.id, now)).toBeNull();
        await repo.contacts.markMerged(B, contact.id, intruder.id, now);
        await repo.tickets.reassignContact(B, contact.id, intruder.id);
        await repo.accessTokens.deleteByContact(B, contact.id);
        await repo.accessTokens.deleteByContact(B, old.id);
        await repo.accessTokens.deleteByTicket(B, ticket.id);
        await repo.accessTokens.deleteExpired(B, ticket.id, new Date(Date.now() + 1e9));
        expect((await repo.tickets.idsByContact?.(B, contact.id)) ?? []).toEqual([]);
        expect((await repo.contacts.hold?.(B, contact.id)) ?? false).toBe(false);
        // A contact of their own, with somebody else's tickets in the list.
        expect(await repo.contacts.erase(B, intruder.id, ids)).toBe(0);
        expect(await all()).toEqual(before);
      });

      test("deletes the tokens of one contact", async () => {
        const [mine, theirs] = [await ticketIn(A), await ticketIn(A)];
        const [gone, kept] = [await tokenFor(A, mine), await tokenFor(A, theirs)];
        await repo.accessTokens.deleteByContact(B, mine.contactId);
        expect(await repo.accessTokens.findByHash(gone)).not.toBeNull();
        await repo.accessTokens.deleteByContact(A, mine.contactId);
        expect(await repo.accessTokens.findByHash(gone)).toBeNull();
        expect(await repo.accessTokens.findByHash(kept)).not.toBeNull();
      });
    });

    test("a failed transaction leaves nothing behind", async () => {
      expect(repo.capabilities.transactions).toBe(true);
      const scope: HelpdeskScope = { type: "organization", id: "rollback" };
      const contact = await contactIn(scope);
      const attempt = repo.transaction(async (tx) => {
        await tx.tickets.create(scope, {
          number: 1,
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
      await repo.counters.ensure(doomed);
      await repo.counters.ensure(A);
      await repo.transaction((tx) => tx.purge(doomed));
      expect((await repo.tickets.list(doomed, byNewest)).items).toEqual([]);
      expect((await repo.contacts.list(doomed, { limit: 50 })).items).toEqual([]);
      expect(await repo.tickets.findById(A, kept.id)).not.toBeNull();
      expect(await repo.counters.next(doomed)).toBeNull();
      expect(await repo.counters.next(A)).toBeNumber();
    });
  });
}
