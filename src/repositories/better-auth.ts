import type { DBAdapter, DBTransactionAdapter, Where } from "better-auth";
import { HelpdeskError } from "../core/errors.js";
import { fromScopeKey, type HelpdeskScope, toScopeKey } from "../core/scope.js";
import type { Contact, Conversation, Message, Page, PageRequest, Ticket } from "../core/types.js";
import type { HelpdeskEvent } from "../events/events.js";
import { decodeCursor, encodeCursor } from "../shared/cursor.js";
import { isDeadlock } from "../shared/deadlock.js";
import { isMalformedValue } from "../shared/ids.js";
import type { ContactGuard, HelpdeskRepository, OutboxRecord } from "./contract.js";

export const MODELS = {
  contact: "helpdeskContact",
  ticket: "helpdeskTicket",
  conversation: "helpdeskConversation",
  message: "helpdeskMessage",
  accessToken: "helpdeskAccessToken",
  outbox: "helpdeskOutbox",
  counter: "helpdeskCounter",
} as const;

const BATCH = 100;

/** Default repository, on whatever database adapter the host gave Better Auth. */
export function createBetterAuthRepository(adapter: DBAdapter): HelpdeskRepository {
  // The adapter factory stores `false` here when `transaction()` only runs sequentially.
  const transactions = typeof adapter.options?.adapterConfig.transaction === "function";
  return build(adapter, transactions, (work) => {
    const run = () => adapter.transaction((trx) => work(build(trx, transactions, null)));
    // Without a rollback, running it again would repeat what it already wrote.
    return transactions ? againAfterDeadlock(run) : run();
  });
}

/** Up to five times in all. Only for what can be repeated as a whole. */
async function againAfterDeadlock<T>(run: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await run();
    } catch (error) {
      if (tries === 5 || !isDeadlock(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * tries));
    }
  }
}

type RunTransaction = <T>(work: (repository: HelpdeskRepository) => Promise<T>) => Promise<T>;

function build(
  db: DBTransactionAdapter,
  transactions: boolean,
  runTransaction: RunTransaction | null,
): HelpdeskRepository {
  const paginate = createPaginate(db);
  /**
   * Hands over the ids of all matching rows, 100 at a time, so that the writes can name them. A
   * write that finds its rows itself also locks the gaps between them on MySQL, and others wait.
   * There, the first read of a transaction decides what all later ones see. So take every lock
   * before you call this. It always goes on after the last id: rows that somebody else has deleted
   * since that first read are still found, and looking for "the next ones" would never end.
   */
  async function eachIds(
    model: string,
    where: Where[],
    work: (ids: string[]) => Promise<unknown>,
  ): Promise<void> {
    let last: string | undefined;
    do {
      const rows = await db.findMany<Row>({
        model,
        where: last ? [...where, { ...is("id", last), operator: "gt" }] : where,
        sortBy: { field: "id", direction: "asc" },
        limit: BATCH,
        select: ["id"],
      });
      const ids = rows.map((row) => String(row.id));
      if (ids.length > 0) await work(ids);
      last = ids[BATCH - 1];
    } while (last);
  }
  const allIds = async (model: string, where: Where[]) => {
    const all: string[] = [];
    await eachIds(model, where, async (ids) => all.push(...ids));
    return all;
  };
  const removeAll = (
    scope: HelpdeskScope,
    model: string,
    where: Where,
    before?: (ids: string[]) => Promise<unknown>,
  ) =>
    eachIds(model, [...scopeWhere(scope), where], async (ids) => {
      await before?.(ids);
      await db.deleteMany({ model, where: [...scopeWhere(scope), isIn("id", ids)] });
    });
  const guarded = (scope: HelpdeskScope, id: string, guard: ContactGuard = {}): Where[] => {
    const where = activeContact(scope, id);
    for (const field of ["version", "identityKey"] as const) {
      const value = guard[field];
      if (value !== undefined) where.push(is(field, value));
    }
    return where;
  };
  const repository: HelpdeskRepository = {
    capabilities: { transactions },
    transaction: (work) => (runTransaction ? runTransaction(work) : work(repository)),

    tickets: {
      create: async (scope, input) =>
        toTicket(
          await db.create<Row>({
            model: MODELS.ticket,
            data: scoped(scope, {
              ...input,
              numberKey: input.number === null ? null : numberKey(scope, input.number),
            }),
          }),
        ),
      findById: (scope, id) => findOne(db, MODELS.ticket, scope, "id", id, toTicket),
      findByNumber: (scope, number) =>
        findOne(db, MODELS.ticket, scope, "numberKey", numberKey(scope, number), toTicket),
      findByDedupeKey: (scope, key) =>
        findOne(db, MODELS.ticket, scope, "dedupeKey", key, toTicket),
      async list(scope, query) {
        const where = scopeWhere(scope);
        const { within } = query;
        if (within && "teamIds" in within) {
          // PostgreSQL and MySQL refuse an empty `in` list.
          if (within.teamIds.length === 0) return { items: [], nextCursor: null };
          where.push(isIn("teamId", within.teamIds));
        } else if (within) {
          where.push(is("assigneeId", "assigneeId" in within ? within.assigneeId : null));
          if ("unassigned" in within) where.push(is("teamId", null));
        }
        if (query.status) where.push(isIn("status", query.status));
        if (query.priority) where.push(isIn("priority", query.priority));
        if (query.assigneeId !== undefined) where.push(is("assigneeId", query.assigneeId));
        if (query.teamId !== undefined) where.push(is("teamId", query.teamId));
        if (query.contactId !== undefined) where.push(is("contactId", query.contactId));
        return paginate(MODELS.ticket, where, query, query.sortBy, query.order, toTicket);
      },
      async update(scope, id, patch, guard) {
        const where = [...scopeWhere(scope), is("id", id)];
        for (const field of ["version", "status", "contactId", "assigneeId", "teamId"] as const) {
          const value = guard?.[field];
          if (value !== undefined) where.push(is(field, value));
        }
        // The only adapter write whose `where` is a race-safe guard.
        const row = await db.incrementOne<Row>({
          model: MODELS.ticket,
          where,
          increment: { version: 1 },
          set: patch,
        });
        return row && toTicket(row);
      },
      idsByContact: (scope, contactId) =>
        allIds(MODELS.ticket, [...scopeWhere(scope), is("contactId", contactId)]),
      reassignContact: (scope, fromId, toId) =>
        eachIds(MODELS.ticket, [...scopeWhere(scope), is("contactId", fromId)], (ids) =>
          db.updateMany({
            model: MODELS.ticket,
            where: [...scopeWhere(scope), isIn("id", ids), is("contactId", fromId)],
            update: { contactId: toId },
          }),
        ),
      async listUnnumbered(limit) {
        const page = await paginate(
          MODELS.ticket,
          [is("number", null)],
          { limit },
          "createdAt",
          "asc",
          (row) => ({
            scope: fromScopeKey(row.scopeKey),
            id: String(row.id),
            time: new Date(row.createdAt).getTime(),
          }),
        );
        // Those of one millisecond come in no particular order.
        return page.items.sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : 1));
      },
      async assignNumber(scope, id, number) {
        const row = await db.incrementOne<Row>({
          model: MODELS.ticket,
          where: [...scopeWhere(scope), is("id", id), is("number", null)],
          increment: {},
          set: { number, numberKey: numberKey(scope, number) },
        });
        return row !== null;
      },
    },

    counters: {
      async ensure(scope) {
        const find = () => db.findOne<Row>({ model: MODELS.counter, where: scopeWhere(scope) });
        if (await find()) return;
        try {
          await db.create({ model: MODELS.counter, data: scoped(scope, { value: 0 }) });
        } catch (error) {
          if (!(await find())) throw error;
        }
      },
      async next(scope) {
        const row = await db.incrementOne<Row>({
          model: MODELS.counter,
          where: scopeWhere(scope),
          increment: { value: 1 },
        });
        return row?.value ?? null;
      },
    },

    conversations: {
      create: async (scope, input) =>
        toConversation(
          await db.create<Row>({ model: MODELS.conversation, data: scoped(scope, input) }),
        ),
      findById: (scope, id) => findOne(db, MODELS.conversation, scope, "id", id, toConversation),
      listByTicket: (scope, ticketId, page) =>
        paginate(
          MODELS.conversation,
          [...scopeWhere(scope), is("ticketId", ticketId)],
          page,
          "createdAt",
          "asc",
          toConversation,
        ),
    },

    messages: {
      create: async (scope, input) =>
        toMessage(await db.create<Row>({ model: MODELS.message, data: scoped(scope, input) })),
      findByDedupeKey: (scope, key) =>
        findOne(db, MODELS.message, scope, "dedupeKey", key, toMessage),
      list(scope, query) {
        const where = [...scopeWhere(scope), is("conversationId", query.conversationId)];
        if (query.visibility) where.push(is("visibility", query.visibility));
        return paginate(MODELS.message, where, query, "createdAt", query.order, toMessage);
      },
    },

    contacts: {
      async findOrCreate(scope, input) {
        const find = () =>
          findOne(db, MODELS.contact, scope, "identityKey", input.identityKey, toContact);
        const existing = await find();
        if (existing) return { contact: existing, created: false };
        try {
          const row = await db.create<Row>({
            model: MODELS.contact,
            data: scoped(scope, {
              ...input,
              version: 0,
              mergedIntoId: null,
              mergedAt: null,
              deletedAt: null,
            }),
          });
          return { contact: toContact(row), created: true };
        } catch (error) {
          // Adapters report unique violations differently, so look for the winner instead.
          const winner = await find();
          if (winner) return { contact: winner, created: false };
          throw error;
        }
      },
      findById: (scope, id) => findOne(db, MODELS.contact, scope, "id", id, toContact),
      async lock(scope, id, guard) {
        const row = await db.incrementOne<Row>({
          model: MODELS.contact,
          where: guarded(scope, id, guard),
          // Writes what is there. A new `version` would tell whoever sees the contact that
          // something was filed for it.
          increment: {},
          set: { deletedAt: null },
        });
        return row && toContact(row);
      },
      hold: async (scope, id, guard) =>
        (await db.updateMany({
          model: MODELS.contact,
          where: guarded(scope, id, guard),
          update: { deletedAt: null },
        })) > 0,
      async update(scope, id, patch, { version }) {
        const row = await db.incrementOne<Row>({
          model: MODELS.contact,
          where: [...activeContact(scope, id), is("version", version)],
          increment: { version: 1 },
          set: patch,
        });
        return row && toContact(row);
      },
      async markMerged(scope, id, targetId, now) {
        // Earlier ones first, so that no tombstone ever points to another.
        await eachIds(MODELS.contact, [...scopeWhere(scope), is("mergedIntoId", id)], (ids) =>
          db.updateMany({
            model: MODELS.contact,
            where: [...scopeWhere(scope), isIn("id", ids)],
            update: { mergedIntoId: targetId },
          }),
        );
        await db.updateMany({
          model: MODELS.contact,
          where: activeContact(scope, id),
          update: { mergedIntoId: targetId, mergedAt: now, identityKey: `merged:${id}` },
        });
      },
      async anonymize(scope, id, now) {
        const nobody = { email: "", emailVerified: false, name: null, userId: null };
        const count = await db.updateMany({
          model: MODELS.contact,
          where: activeContact(scope, id),
          update: { ...nobody, identityKey: `deleted:${id}`, deletedAt: now },
        });
        if (count === 0) return null;
        let merged = 0;
        await eachIds(MODELS.contact, [...scopeWhere(scope), is("mergedIntoId", id)], (ids) => {
          merged += ids.length;
          return db.updateMany({
            model: MODELS.contact,
            where: [...scopeWhere(scope), isIn("id", ids)],
            update: { ...nobody, deletedAt: now },
          });
        });
        return merged;
      },
      async erase(scope, id, ticketIds) {
        const where = scopeWhere(scope);
        const count = await db.updateMany({
          model: MODELS.contact,
          where: [...where, is("id", id), is("mergedIntoId", null)],
          update: { deletedAt: new Date() },
        });
        if (count === 0) return null;
        // Whoever writes to a ticket locks it. Wait for them, or their message would stay behind.
        const wait = async (field: string, values: readonly string[]) => {
          for (let at = 0; at < values.length; at += BATCH) {
            await db.updateMany({
              model: MODELS.ticket,
              where: [...where, isIn(field, values.slice(at, at + BATCH))],
              update: { updatedAt: new Date() },
            });
          }
        };
        // By contact, nobody has to know the tickets, but on MySQL others may wait, too.
        if (ticketIds) await wait("id", ticketIds);
        else await wait("contactId", [id]);
        // The first read. Nobody can file for the contact any more, so it finds every ticket.
        const merged = await allIds(MODELS.contact, [...where, is("mergedIntoId", id)]);
        const known = new Set(ticketIds);
        const late: string[] = [];
        const remove = async (ids: string[]) => {
          if (ids.length === 0) return;
          await removeAll(scope, MODELS.conversation, isIn("ticketId", ids), (conversations) =>
            removeAll(scope, MODELS.message, isIn("conversationId", conversations)),
          );
          await removeAll(scope, MODELS.accessToken, isIn("ticketId", ids));
          await db.deleteMany({ model: MODELS.ticket, where: [...where, isIn("id", ids)] });
        };
        // 0.0.2 leaves tickets and tokens with a merged contact.
        for (const contactId of [...merged, id]) {
          await removeAll(scope, MODELS.accessToken, is("contactId", contactId));
          await eachIds(MODELS.ticket, [...where, is("contactId", contactId)], async (ids) => {
            late.push(...ids.filter((ticket) => !known.has(ticket)));
            await remove(ids.filter((ticket) => known.has(ticket)));
          });
        }
        // Tickets that nobody told us about were not locked before the first read, so on MySQL we
        // may not see what was written to them since. Writes do not miss that, but lock gaps, and
        // others wait. So these tickets come last, right before the commit. This is the only lock
        // that is taken out of order. If that ends in a deadlock, everything runs again.
        await wait("id", late);
        for (let at = 0; at < late.length; at += BATCH) {
          const ids = late.slice(at, at + BATCH);
          const of = [...where, isIn("ticketId", ids)];
          // A row that we have changed is one that we can read. So the value must be another one
          // than before, and no conversation is from 1970.
          await db.updateMany({
            model: MODELS.conversation,
            where: of,
            update: { createdAt: new Date(86_400_000) },
          });
          // Not `removeAll`: it would look for the messages first, and may not see all of them.
          await eachIds(MODELS.conversation, of, (conversations) =>
            db.deleteMany({
              model: MODELS.message,
              where: [...where, isIn("conversationId", conversations)],
            }),
          );
          await remove(ids);
        }
        await removeAll(scope, MODELS.contact, is("mergedIntoId", id));
        await db.deleteMany({ model: MODELS.contact, where: [...where, is("id", id)] });
        return merged.length;
      },
      async listByUser(userId) {
        const all: { scope: HelpdeskScope; contact: Contact }[] = [];
        let cursor: string | undefined;
        do {
          const { items, nextCursor } = await paginate(
            MODELS.contact,
            [is("userId", userId)],
            { limit: BATCH, cursor },
            "createdAt",
            "asc",
            (row) => ({ scope: fromScopeKey(row.scopeKey), contact: toContact(row) }),
          );
          all.push(...items);
          cursor = nextCursor ?? undefined;
        } while (cursor);
        return all;
      },
      findByIdentityKey: (scope, key) =>
        findOne(db, MODELS.contact, scope, "identityKey", key, toContact),
      list(scope, query) {
        const where = scopeWhere(scope);
        const { email, mergedIntoId = null } = query;
        where.push(is("mergedIntoId", mergedIntoId));
        if (mergedIntoId === null) where.push(is("deletedAt", null));
        if (email !== undefined) where.push(is("email", email));
        return paginate(MODELS.contact, where, query, "createdAt", "desc", toContact);
      },
    },

    accessTokens: {
      async create(scope, input) {
        await db.create({
          model: MODELS.accessToken,
          data: scoped(scope, { ...input, createdAt: new Date() }),
        });
      },
      async findByHash(tokenHash) {
        const row = await db.findOne<Row>({
          model: MODELS.accessToken,
          where: [is("tokenHash", tokenHash)],
        });
        return (
          row && {
            scope: fromScopeKey(row.scopeKey),
            tokenHash: row.tokenHash,
            ticketId: row.ticketId,
            contactId: row.contactId,
            expiresAt: new Date(row.expiresAt),
          }
        );
      },
      async deleteExpired(scope, ticketId, now) {
        await db.deleteMany({
          model: MODELS.accessToken,
          where: [
            ...scopeWhere(scope),
            is("ticketId", ticketId),
            { field: "expiresAt", operator: "lte", value: now },
          ],
        });
      },
      async deleteByTicket(scope, ticketId) {
        await db.deleteMany({
          model: MODELS.accessToken,
          where: [...scopeWhere(scope), is("ticketId", ticketId)],
        });
      },
      deleteByContact: (scope, contactId) =>
        removeAll(scope, MODELS.accessToken, is("contactId", contactId)),
    },

    outbox: {
      async append(scope, { event, actor, occurredAt, availableAt, attempts }) {
        const row = await db.create<Row>({
          model: MODELS.outbox,
          data: scoped(scope, {
            type: event.type,
            payload: JSON.stringify({ actor, data: event.data }),
            status: "pending",
            attempts,
            availableAt,
            lastError: null,
            createdAt: occurredAt,
          }),
        });
        return toOutboxRecord(row);
      },
      async due(now, limit) {
        const rows = await db.findMany<Row>({
          model: MODELS.outbox,
          where: [is("status", "pending"), { field: "availableAt", operator: "lte", value: now }],
          sortBy: { field: "availableAt", direction: "asc" },
          limit,
        });
        return rows.map(toOutboxRecord);
      },
      async claim(record, leaseUntil) {
        const row = await db.incrementOne<Row>({
          model: MODELS.outbox,
          where: claimed(record),
          increment: { attempts: 1 },
          set: { availableAt: leaseUntil },
        });
        return row && toOutboxRecord(row);
      },
      async complete(record) {
        await db.deleteMany({ model: MODELS.outbox, where: [is("id", record.event.id)] });
      },
      async fail(record, { status, availableAt, error }) {
        await db.updateMany({
          model: MODELS.outbox,
          where: claimed(record),
          update: { status, availableAt, lastError: error.replaceAll("\0", "").slice(0, 1000) },
        });
      },
      listDead: (scope, page) =>
        paginate(
          MODELS.outbox,
          [...scopeWhere(scope), is("status", "dead")],
          page,
          "createdAt",
          "desc",
          toOutboxRecord,
        ),
      async retry(scope, id, now) {
        const count = await db.updateMany({
          model: MODELS.outbox,
          where: [...scopeWhere(scope), is("id", id), is("status", "dead")],
          update: { status: "pending", attempts: 0, availableAt: now },
        });
        return count > 0;
      },
    },

    async purge(scope) {
      // Children first: not every database enforces the cascading foreign keys.
      for (const model of [
        MODELS.outbox,
        MODELS.accessToken,
        MODELS.message,
        MODELS.conversation,
        MODELS.ticket,
        MODELS.contact,
        MODELS.counter,
      ]) {
        await db.deleteMany({ model, where: scopeWhere(scope) });
      }
    },

    async forgetUser(userId) {
      // Not in a transaction, so that each look sees what is committed by then.
      for (const [model, field] of [
        [MODELS.contact, "userId"],
        [MODELS.ticket, "assigneeId"],
        [MODELS.message, "authorUserId"],
      ] as const) {
        await eachIds(model, [is(field, userId)], (ids) => {
          const write = () =>
            db.updateMany({
              model,
              where: [isIn("id", ids), is(field, userId)],
              update: { [field]: null },
            });
          // An erasure locks messages in another order. In a transaction, all of it has to run again.
          return runTransaction ? againAfterDeadlock(write) : write();
        });
      }
    },
  };
  return repository;
}

// biome-ignore lint/suspicious/noExplicitAny: adapter rows are untyped; the `to*` mappers below are the boundary.
type Row = Record<string, any>;

const is = (field: string, value: Where["value"]): Where => ({ field, value });
const isIn = (field: string, values: readonly string[]): Where => ({
  field,
  operator: "in",
  value: [...values],
});
const scopeWhere = (scope: HelpdeskScope): Where[] => [is("scopeKey", toScopeKey(scope))];
const scoped = <T extends object>(scope: HelpdeskScope, data: T) => ({
  ...data,
  scopeKey: toScopeKey(scope),
});
const activeContact = (scope: HelpdeskScope, id: string): Where[] => [
  ...scopeWhere(scope),
  is("id", id),
  is("mergedIntoId", null),
  is("deletedAt", null),
];
const numberKey = (scope: HelpdeskScope, number: number) => `${toScopeKey(scope)}#${number}`;
const claimed = (record: OutboxRecord): Where[] => [
  is("id", record.event.id),
  is("status", "pending"),
  is("attempts", record.attempts),
];

async function findOne<T>(
  db: DBTransactionAdapter,
  model: string,
  scope: HelpdeskScope,
  field: string,
  value: string,
  map: (row: Row) => T,
): Promise<T | null> {
  const row = await db.findOne<Row>({ model, where: [...scopeWhere(scope), is(field, value)] });
  return row && map(row);
}

/**
 * Lists sorted by a date, one page at a time. Rows of the same millisecond are ordered by id, in
 * the order the database gives ids. A `where` cannot nest, so "later, or as late with a higher
 * id" takes two queries. See ADR 0005.
 */
const createPaginate =
  (db: DBTransactionAdapter) =>
  async <T>(
    model: string,
    where: Where[],
    { limit, cursor }: PageRequest,
    sortBy: string,
    order: "asc" | "desc",
    map: (row: Row) => T,
  ): Promise<Page<T>> => {
    const tag = `${sortBy}:${order}`;
    const from = cursor === undefined ? null : decodeCursor(tag, cursor);
    const timeOf = (row: Row) => new Date(row[sortBy]).getTime();
    const at = (operator: "gte" | "lt", time: number): Where => ({
      ...is(sortBy, new Date(time)),
      operator,
    });
    /** Rows of one millisecond, by id. A range, because a database may store microseconds. */
    const sameTime = (time: number, limit: number, afterId?: string) =>
      db.findMany<Row>({
        model,
        where: [
          ...where,
          at("gte", time),
          at("lt", time + 1),
          ...(afterId ? [{ ...is("id", afterId), operator: "gt" } as const] : []),
        ],
        sortBy: { field: "id", direction: "asc" },
        limit,
      });

    const page = from
      ? await sameTime(from.time, limit + 1, from.id).catch((error) => {
          throw isMalformedValue(error) ? new HelpdeskError("INVALID_CURSOR") : error;
        })
      : [];
    let more = page.splice(limit).length > 0;
    if (!more) {
      const room = limit - page.length;
      const next = await db.findMany<Row>({
        model,
        where: from
          ? [...where, order === "asc" ? at("gte", from.time + 1) : at("lt", from.time)]
          : where,
        sortBy: { field: sortBy, direction: order },
        limit: room + 1,
      });
      const last = next[room - 1];
      more = next.length > room;
      if (more && last) {
        // The page may end among rows of one millisecond, which came in no particular order.
        // Read them again by id, or the next page would repeat some and skip others.
        const time = timeOf(last);
        const start = next.findIndex((row) => timeOf(row) === time);
        if (timeOf(next[start + 1] as Row) === time) {
          const sorted = await sameTime(time, room - start);
          // Empty only if every one of them changed in the meantime.
          if (sorted[0]) next.splice(start, next.length, ...sorted);
        }
      }
      page.push(...next.slice(0, room));
    }
    const last = page.at(-1);
    return {
      items: page.map(map),
      nextCursor: more && last ? encodeCursor(tag, { time: timeOf(last), id: last.id }) : null,
    };
  };

// Explicit mappers keep storage-only columns (scopeKey, dedupeKey, identityKey) out of the domain.

const toTicket = (row: Row): Ticket => ({
  id: row.id,
  number: row.number ?? null,
  contactId: row.contactId,
  subject: row.subject,
  status: row.status,
  priority: row.priority,
  assigneeId: row.assigneeId ?? null,
  teamId: row.teamId ?? null,
  version: row.version,
  createdAt: new Date(row.createdAt),
  updatedAt: new Date(row.updatedAt),
  closedAt: row.closedAt ? new Date(row.closedAt) : null,
});

const toConversation = (row: Row): Conversation => ({
  id: row.id,
  ticketId: row.ticketId ?? null,
  contactId: row.contactId,
  channel: row.channel,
  createdAt: new Date(row.createdAt),
});

const toMessage = (row: Row): Message => ({
  id: row.id,
  conversationId: row.conversationId,
  authorType: row.authorType,
  authorUserId: row.authorUserId ?? null,
  authorContactId: row.authorContactId ?? null,
  visibility: row.visibility,
  body: row.body,
  createdAt: new Date(row.createdAt),
});

const toContact = (row: Row): Contact => ({
  id: row.id,
  email: row.email,
  emailVerified: Boolean(row.emailVerified),
  name: row.name ?? null,
  userId: row.userId ?? null,
  version: row.version,
  mergedIntoId: row.mergedIntoId ?? null,
  mergedAt: row.mergedAt ? new Date(row.mergedAt) : null,
  deletedAt: row.deletedAt ? new Date(row.deletedAt) : null,
  createdAt: new Date(row.createdAt),
});

function toOutboxRecord(row: Row): OutboxRecord {
  const { actor, data } = JSON.parse(row.payload);
  return {
    attempts: row.attempts,
    event: {
      id: row.id,
      type: row.type,
      scope: fromScopeKey(row.scopeKey),
      actor,
      occurredAt: new Date(row.createdAt),
      data,
    } as HelpdeskEvent,
  };
}
