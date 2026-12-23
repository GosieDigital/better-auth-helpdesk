# Database design

## Tables

Seven tables, created by the usual `npx auth@latest migrate` or `generate`: `helpdeskContact`,
`helpdeskTicket`, `helpdeskConversation`, `helpdeskMessage`, `helpdeskAccessToken`, `helpdeskOutbox`,
`helpdeskCounter`.
Columns and indexes are in [`src/plugin/schema.ts`](../src/plugin/schema.ts). Rename them with the
`schema` option.

- Every table has `scopeKey`, and every compound index a tenant query uses starts with it.
- `dedupeKey` is always filled, with a random value if the caller gave no idempotency key: a unique
  index over NULLs does not behave the same in every database.
- `helpdeskCounter` has one row per scope with the last ticket number. `numberKey` on the ticket, `<scopeKey>#<number>`,
  is what makes a number unique. It is NULL only for tickets that were filed before 0.0.3 and not numbered yet.
- `helpdeskContact.mergedIntoId` and `deletedAt` mark contacts that are kept only as authors.
- There is no index on `teamId`: on MySQL it is a `TEXT` column since 0.0.1, which cannot be indexed. The list of a team
  reads the scope's tickets by date until the page is full.
- Foreign keys cascade from ticket to conversation to message only.
- **On MySQL, Better Auth's own migration creates no foreign keys.** Nothing here relies on them: what is deleted is
  deleted table by table.
- Without foreign keys, a ticket or message that a user files at the very moment they are deleted can keep their id.
- When Better Auth deletes a user, references to them become NULL; the texts they wrote stay. The plugin does this itself,
  because of MySQL. Deleting the row of a user by other means leaves the old id there.
- There is deliberately no foreign key to `organization`: single-tenant mode has no such table. After
  deleting an organization, call `auth.api.purgeHelpdeskOrganization`.

## What is guaranteed depends on your adapter

Better Auth's `adapter.transaction()` always exists, but on some setups it only runs the steps one after
the other. The plugin reads which one it is, exposes it as `repository.capabilities.transactions`, logs a
warning at startup if there are none, and refuses to start if you set `requireTransactions: true`.

"Tested" means that CI runs the whole repository contract and races between concurrent requests, with one Better
Auth version and the database versions listed in [COMPATIBILITY.md](COMPATIBILITY.md#databases). "Not tested"
means nobody has checked: it may work. "Not supported" means we know of a defect.

| Setup                                            | Transactions                      | Status                                                                               |
| ------------------------------------------------ | --------------------------------- | ------------------------------------------------------------------------------------ |
| PostgreSQL, `pg` Pool                            | yes                               | **Tested**, with random, UUID and serial ids                                         |
| MySQL, `mysql2` pool                             | yes                               | **Tested**, with random and serial ids                                               |
| SQLite, `bun:sqlite`                             | yes                               | **Tested**                                                                           |
| SQLite, `node:sqlite`                            | yes                               | Smoke test only: filing and reading a ticket                                         |
| Drizzle on PostgreSQL or MySQL                   | **only with `transaction: true`** | **Tested**, with that option and random ids                                          |
| Prisma on PostgreSQL                             | **only with `transaction: true`** | **Tested**, with that option and random ids                                          |
| Prisma on MySQL                                  | –                                 | **Not supported**, see below                                                         |
| Drizzle on `bun:sqlite` or `better-sqlite3`      | **no, whatever the option says**  | **Not supported**, see below                                                         |
| Other Drizzle and Prisma setups                  | only with `transaction: true`     | Not tested                                                                           |
| `better-sqlite3`, Kysely `{ db }`, `{ dialect }` | see the adapter's source          | Not tested                                                                           |
| MongoDB, Cloudflare D1                           | D1: no                            | Not tested                                                                           |
| SQL Server                                       | –                                 | **Not supported.** Long messages do not fit its columns.                             |
| Memory adapter                                   | yes                               | Development only: no unique indexes, and paging is unreliable among equal timestamps |

**Prisma on MySQL** first looks for the row and then updates it by id alone. In our test with Prisma 7.10 all
of several concurrent edits to one version succeeded, and all of several workers got the same event. Edits can
therefore overwrite each other, and events are delivered several times. The plugin logs a warning at startup.
Use Better Auth's own MySQL support or Drizzle.

**Drizzle with a synchronous SQLite driver** commits before our asynchronous callback has finished. With
`transaction: true` the plugin cannot see this: it reports transactions, and nothing is rolled back. Pass the
database to Better Auth directly instead. We confirmed this with `bun:sqlite`; Drizzle runs `better-sqlite3`
transactions the same way.

**With transactions**, a ticket, its conversation, its first message and their events are stored together or
not at all.

**Without**, a crash between two writes can leave:

- a ticket without its conversation or first message. With an idempotency key, the request and its retries
  answer `IDEMPOTENCY_CONFLICT` instead of pretending it worked. Retry with the same key first,
  because the original request may still be running; use a new key only if the conflict stays.
- a stored change whose event was never recorded, so its after hook never runs. A retry with the same
  idempotency key returns the stored result and does not make up for the event.

Merging, anonymizing and erasing contacts are refused without transactions, with
`TRANSACTIONS_REQUIRED`: half of any of these would be worse than none.

Guarded updates (version, status, outbox claims) do not depend on transactions. They use the
adapter's `incrementOne`, which Better Auth specifies as atomic for a single row. The tests check it, because
not every setup keeps that promise.

## Working with your own transactions

- The helpdesk opens its own transaction for every write and cannot join yours. Called inside one of Better
  Auth's, it throws; see [HOOKS.md](HOOKS.md#do-not-call-the-helpdesk-inside-a-better-auth-transaction).
- Before hooks run before the transaction, after hooks once it has committed. Neither can roll it back; a
  before hook can prevent it.
- To tie your own data to a ticket, write it from an after hook and make that write idempotent on `event.id`.
- Set `requireTransactions: true` in production, so that a changed adapter option stops the start instead of
  weakening the guarantee.

## Locks

A write that touches several rows takes them in this order: **contacts by id, tickets, the counter, new rows.** Filing a
ticket locks its contact and then the counter, so tickets of one scope are stored one after the other. Merging and
erasing lock the contact first, which is what keeps a ticket from being filed for a contact that is on its way out.

If the database still reports a deadlock, the transaction runs again, up to five times. That is why before hooks run
outside of it.

What must still be true once a lock is held is part of the lock's `where`: the `version` of both contacts for a merge, and
the `identityKey` of a visitor's contact for a ticket and its token. The row that comes back is not compared. In MySQL's
REPEATABLE READ it is read from a snapshot that may be older than the lock.

Erasing reads ids in portions but deletes everything in one transaction. Requests for that contact wait meanwhile.

Upgrading an existing database: [UPGRADING.md](UPGRADING.md).

## Limits

- Messages have at most 20,000 characters, so that they fit a MySQL `TEXT` column in any script.
- Lists return at most 100 items. A list sorted by `updatedAt` can show an item again, or miss it, if
  the item changes while you page: it really did move.
- Items with the same millisecond have no meaningful order among each other. Paging still returns each of them
  once ([how](DECISIONS/0005-cursor-without-nested-where.md)).
- NUL characters are removed from messages, because PostgreSQL cannot store them.
- `generateId: "serial"` is refused on SQLite with Better Auth's built-in adapter. SQLite gives the id of a
  deleted user or organization to the next one, who would then see the old tickets.
- Where ids are UUIDs or numbers, a malformed one is answered with `VALIDATION_ERROR` (HTTP 400) if the database
  refuses to look for it, and with "not found" otherwise. This is tested with `pg` and `mysql2`. Through Drizzle and
  Prisma, only random ids are tested.
- An outbox row that was damaged by other means, so that its JSON cannot be read, stops the sweep with an error
  until you fix or delete it.
