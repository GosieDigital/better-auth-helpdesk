# Database design

## Tables

Six tables, created by the usual `npx auth@latest migrate` or `generate`: `helpdeskContact`,
`helpdeskTicket`, `helpdeskConversation`, `helpdeskMessage`, `helpdeskAccessToken`, `helpdeskOutbox`.
Columns and indexes are in [`src/plugin/schema.ts`](../src/plugin/schema.ts). Rename them with the
`schema` option.

- Every table has `scopeKey`, and every compound index a tenant query uses starts with it.
- `dedupeKey` is always filled, with a random value if the caller gave no idempotency key: a unique
  index over NULLs does not behave the same in every database.
- Foreign keys cascade from ticket to conversation to message only. References to users become NULL
  when the user is deleted; the texts they wrote stay.
- There is deliberately no foreign key to `organization`: single-tenant mode has no such table. After
  deleting an organization, call `auth.api.purgeHelpdeskOrganization`.

## What is guaranteed depends on your adapter

Better Auth's `adapter.transaction()` always exists, but on some setups it only runs the steps one after
the other. The plugin reads which one it is, exposes it as `repository.capabilities.transactions`, logs a
warning at startup if there are none, and refuses to start if you set `requireTransactions: true`.

| Setup                            | Transactions                                               | Tested here                                                                              |
| -------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `pg` Pool                        | yes                                                        | yes, PostgreSQL 16                                                                       |
| `bun:sqlite`, `node:sqlite`      | yes                                                        | yes                                                                                      |
| `better-sqlite3`, `mysql2` pool  | yes, according to the adapter source                       | no                                                                                       |
| Drizzle, Prisma                  | **only with `transaction: true`** in the adapter options   | once, by hand: the repository contract passed on PostgreSQL. Not in CI.                  |
| Kysely `{ db }` or `{ dialect }` | only with `transaction: true` next to it                   | no                                                                                       |
| MongoDB                          | if you pass `client` and run a replica set                 | no                                                                                       |
| Cloudflare D1                    | no                                                         | no                                                                                       |
| SQL Server                       | –                                                          | **Not supported.** The generated Prisma schema is invalid, and long messages do not fit. |
| Memory adapter                   | yes, but does not enforce unique indexes; development only | capability only                                                                          |

**With transactions**, a ticket, its conversation, its first message and their events are stored together or
not at all.

**Without**, a crash between two writes can leave:

- a ticket without its conversation or first message. With an idempotency key, the request and its retries
  answer `IDEMPOTENCY_CONFLICT` instead of pretending it worked. Retry with the same key first,
  because the original request may still be running; use a new key only if the conflict stays.
- a stored change whose event was never recorded, so its after hook never runs. A retry with the same
  idempotency key returns the stored result and does not make up for the event.

Guarded updates (version, status, outbox claims) do not depend on transactions. They use the
adapter's `incrementOne`, which Better Auth specifies as atomic for a single row.

## Limits

- Messages have at most 20,000 characters, so that they fit a MySQL `TEXT` column in any script.
- Lists return at most 100 items. A list sorted by `updatedAt` can show an item again, or miss it, if
  the item changes while you page: it really did move.
- Paging stops with an error after roughly 150 records that share the same millisecond, because the cursor
  has to remember each of them. Spread the timestamps when you import data in bulk.
- `generateId: "serial"` is refused on SQLite with Better Auth's built-in adapter. SQLite gives the id of a
  deleted user or organization to the next one, who would then see the old tickets.
- With PostgreSQL and `generateId: "uuid"`, an id that is not a UUID is a database error (HTTP 500)
  rather than a 404. Better Auth's own endpoints do the same.
