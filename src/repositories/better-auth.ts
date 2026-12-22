import type { DBAdapter, DBTransactionAdapter, Where } from "better-auth";
import { HelpdeskError } from "../core/errors.js";
import { fromScopeKey, type HelpdeskScope, toScopeKey } from "../core/scope.js";
import type { Contact, Conversation, Message, Page, PageRequest, Ticket } from "../core/types.js";
import type { HelpdeskEvent } from "../events/events.js";
import { decodeCursor, encodeCursor } from "../shared/cursor.js";
import { isDeadlock } from "../shared/deadlock.js";
import { isMalformedValue } from "../shared/ids.js";
import type { HelpdeskRepository, OutboxRecord } from "./contract.js";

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
  return build(adapter, transactions, async (work) => {
    for (let tries = 1; ; tries++) {
      try {
        return await adapter.transaction((trx) => work(build(trx, transactions, null)));
      } catch (error) {
        // Without a rollback, running it again would repeat what it already wrote.
        if (!transactions || tries === 5 || !isDeadlock(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * tries));
      }
    }
  });
}

type RunTransaction = <T>(work: (repository: HelpdeskRepository) => Promise<T>) => Promise<T>;

function build(
  db: DBTransactionAdapter,
  transactions: boolean,
  runTransaction: RunTransaction | null,
): HelpdeskRepository {
  const paginate = createPaginate(db);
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
      async reassignContact(scope, fromId, toId) {
        await db.updateMany({
          model: MODELS.ticket,
          where: [...scopeWhere(scope), is("contactId", fromId)],
          update: { contactId: toId },
        });
      },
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
      async lock(scope, id) {
        const row = await db.incrementOne<Row>({
          model: MODELS.contact,
          where: activeContact(scope, id),
          // Writes what is there. A new `version` would tell whoever sees the contact that
          // something was filed for it.
          increment: {},
          set: { deletedAt: null },
        });
        return row && toContact(row);
      },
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
        await db.updateMany({
          model: MODELS.contact,
          where: [...scopeWhere(scope), is("mergedIntoId", id)],
          update: { mergedIntoId: targetId },
        });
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
        return db.updateMany({
          model: MODELS.contact,
          where: [...scopeWhere(scope), is("mergedIntoId", id)],
          update: { ...nobody, deletedAt: now },
        });
      },
      async erase(scope, id) {
        const mine = [...scopeWhere(scope), is("contactId", id)];
        // Plain updates, before any read: they lock the contact against new tickets, and its
        // tickets against new messages. On MySQL, a read would also fix what later reads can
        // see, and miss a message that is committed while we wait for the lock.
        const count = await db.updateMany({
          model: MODELS.contact,
          where: [...scopeWhere(scope), is("id", id), is("mergedIntoId", null)],
          update: { deletedAt: new Date() },
        });
        if (count === 0) return null;
        await db.updateMany({
          model: MODELS.ticket,
          where: mine,
          update: { updatedAt: new Date() },
        });
        const idsOf = async (model: string, where: Where[]) =>
          (await db.findMany<Row>({ model, where, limit: BATCH })).map((row) => String(row.id));
        await db.deleteMany({ model: MODELS.accessToken, where: mine });
        // We never leave a ticket with a merged contact, but 0.0.2 files for them if it still runs.
        for (let after: string | undefined; ; ) {
          const merged = await db.findMany<Row>({
            model: MODELS.contact,
            where: [
              ...scopeWhere(scope),
              is("mergedIntoId", id),
              ...(after ? [{ field: "id", operator: "gt", value: after } as const] : []),
            ],
            sortBy: { field: "id", direction: "asc" },
            limit: BATCH,
          });
          after = merged.at(-1)?.id;
          if (after === undefined) break;
          await db.updateMany({
            model: MODELS.ticket,
            where: [
              ...scopeWhere(scope),
              isIn(
                "contactId",
                merged.map((row) => String(row.id)),
              ),
            ],
            update: { contactId: id },
          });
        }
        for (;;) {
          const tickets = await idsOf(MODELS.ticket, mine);
          if (tickets.length === 0) break;
          const ofTickets = [...scopeWhere(scope), isIn("ticketId", tickets)];
          for (;;) {
            const conversations = await idsOf(MODELS.conversation, ofTickets);
            if (conversations.length === 0) break;
            await db.deleteMany({
              model: MODELS.message,
              where: [...scopeWhere(scope), isIn("conversationId", conversations)],
            });
            await db.deleteMany({
              model: MODELS.conversation,
              where: [...scopeWhere(scope), isIn("id", conversations)],
            });
          }
          // Tokens issued for an earlier contact of the ticket.
          await db.deleteMany({ model: MODELS.accessToken, where: ofTickets });
          await db.deleteMany({
            model: MODELS.ticket,
            where: [...scopeWhere(scope), isIn("id", tickets)],
          });
        }
        const merged = await db.deleteMany({
          model: MODELS.contact,
          where: [...scopeWhere(scope), is("mergedIntoId", id)],
        });
        await db.deleteMany({
          model: MODELS.contact,
          where: [...scopeWhere(scope), is("id", id)],
        });
        return merged;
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
      async deleteByContact(scope, contactId) {
        await db.deleteMany({
          model: MODELS.accessToken,
          where: [...scopeWhere(scope), is("contactId", contactId)],
        });
      },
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
      for (const [model, field] of [
        [MODELS.contact, "userId"],
        [MODELS.ticket, "assigneeId"],
        [MODELS.message, "authorUserId"],
      ] as const) {
        await db.updateMany({ model, where: [is(field, userId)], update: { [field]: null } });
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
