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
- **Every column that refers to another row leads an index,** so that deleting a contact, a ticket or a user does not read
  whole tables. Nine of these indexes are new after 0.0.3. Without them everything works, but deleting is slow.
- When Better Auth deletes a user, references to them become NULL; the texts they wrote stay. The plugin does this itself,
  because of MySQL. Deleting the row of a user by other means leaves the old id there. So can a process that dies at the
  wrong moment, see [below](#ids-of-deleted-users).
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
outside of it. `forgetUser` has no transaction, so there each write of up to 100 rows runs again by itself.

What must still be true once a lock is held is part of the lock's `where`: the `version` of both contacts for a merge, and
the `identityKey` of a visitor's contact for a ticket and its token. The row that comes back is not compared. In MySQL's
REPEATABLE READ it is read from a snapshot that may be older than the lock.

Erasing reads ids in portions but deletes everything in one transaction. Requests for that contact wait meanwhile.

### Two rules for whoever changes this

Both are about MySQL and its default isolation, `REPEATABLE READ`. The code is the same for every database.

- **Look first, then write by id.** A write that finds its rows by an index also locks the gaps next to them, and new rows
  that belong there wait: a new contact, or any ticket that is assigned to nobody. So deletions, merges and
  `forgetUser` read at most 100 ids at a time, and then write `scopeKey` and `id IN (…)`. The tenant stays in both. Only
  `forgetUser` names the user instead, because it is about one account in all tenants. The one exception among these is
  what an erasure does with tickets that it did not know, see below.
- **Take every lock before the first read.** The first plain read of a transaction decides what all later ones see, also
  after waiting for somebody else. What was committed during the wait would be missed and left behind. So a merge locks
  with `contacts.hold`, which reads nothing, and an erasure gets the ids of the tickets from outside of its transaction. What
  has been filed since is locked later, see below.

`bun run test:races` runs deletions and merges against other requests in every order of their steps.

**An erasure does not fail because of new tickets.** Somebody can file for the contact after the plugin has looked for its
tickets and before it locks the contact. Whoever files without pause does so every time. So the list is only a hint, and an
erasure has this order, in one attempt:

1. Look for the ids of the tickets, outside of the transaction.
2. Lock the contact. From now on nobody can file for it. Then lock the tickets from the list, by id.
3. Read for the first time. This finds every ticket, also those that are not in the list. We call these **late**.
4. Delete the tickets from the list, with everything in them, by id.
5. Lock the late tickets by id, which waits for whoever is writing to one of them. Then change `createdAt` of their conversations, delete their
   messages, tokens and conversations, and them.
6. Delete the contact, and those merged into it. Look whether a ticket is left, which only happens with a repository of
   your own: then everything is taken back, and the answer is `CONTACT_CONFLICT`.

- **Why the conversations are changed first.** What somebody wrote to a late ticket between steps 3 and 5 is not in the snapshot that
  MySQL took in step 3, and no plain read shows it. An `UPDATE` finds it, and a row that a transaction has changed is one that it can read.
  `messages` are then deleted by their conversation without looking for them.
- **Why the late ones come last.** Finding rows by ticket or by conversation locks the gaps next to them on MySQL. Right before the commit, that is short.
- **Step 5 locks tickets out of order.** Whoever has locked a late ticket and wants a known one, as `forgetUser` can, ends in a
  deadlock with the erasure. The database ends one of the two, everything of that one is taken back, and it runs again, up to five times.
  If you have added foreign keys on MySQL, a visitor's reply to a known ticket can cause one, too: it has the ticket, and the key wants
  the contact. An erasure that runs again takes as long again, and whatever was filed in between is late.
- What had been accepted when the contact was locked is erased as a whole. A visitor who comes later finds no contact, becomes a
  new one, and keeps everything. An agent is told `CONTACT_NOT_FOUND`.
- It can still end with an error of the database, like every write: a lock that took longer than
  `innodb_lock_wait_timeout`, or a deadlock five times in a row. Nothing is deleted then, and the answer is that error. Only deadlocks are repeated.
- It answers `CONTACT_CONFLICT` if another contact is merged into this one while it runs: `beforeContactDelete`
  has not been asked about that one. A repository of your own can cause it, too, see [PROVIDER-CONTRACTS.md](PROVIDER-CONTRACTS.md#what-changed-after-003).
- A process of 0.0.2 that still runs does not lock the contact it files for, and nothing can keep it out, see
  [UPGRADING.md](UPGRADING.md).

### Who still waits

- **Whoever has to do with the contact** that is being deleted or merged.
- **Anybody, while thousands of tickets are erased on MySQL with random ids.** An erasure locks rows only, except for late tickets. But if a new row
  has to go into a full page of the table, MySQL splits the page and turns the lock on the row after the split into one on
  the end of the page before it. Whoever wants to insert there waits until the erasure is finished, or fails after
  `innodb_lock_wait_timeout`, 50 seconds. If they are filing a ticket, they hold the counter, and everybody in the same
  helpdesk waits behind them. We saw it in every series of erasures of 10,000 tickets, for 5 to 37 seconds, and in none of 1,000 or
  fewer. Serial ids are always inserted at the end, and nobody waited.

  **What helps:** `READ COMMITTED`, with which MySQL does not do this. It is a setting of your server or pool,
  `SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED` for each connection, and the plugin does not change it. Our whole
  MySQL suite and `test:races` pass with it on 8.4. Otherwise
  erase such contacts when little is going on. A buffer pool that holds your data makes it several times shorter.
- **Anybody, for a moment, while a contact is erased for whom somebody files without pause,** on MySQL with its default isolation.
  Late tickets lock gaps, right before the commit. These are the ones that were filed while the plugin looked for the others or waited for the contact, or
  before it ran again after a deadlock. Usually these are few. The more there are, the longer it takes.
- **Anybody, for a short time, if the tables have only a few hundred rows** and the database is MySQL. If 100 ids are a
  large part of a table, MySQL reads and locks all of it. The longest wait was about 75 ms.
- **`purgeHelpdeskOrganization`** deletes by tenant and still locks gaps.

All of it is [measured](PERFORMANCE.md#while-somebody-is-deleted).

## Ids of deleted users

**With enforced foreign keys to the `user` table, the id of a deleted user never stays anywhere.** Without them, the plugin
removes it, and this holds as long as the processes live and the database answers. **If a process dies or a query fails
between the commit of a ticket, a message or a deletion and the step after it, the id stays until you remove it.** The
plugin does not notice. It is only the id: on a ticket that looks assigned, on a message, or on a contact. It gives nobody
access.

| Tables created by                                     | Foreign keys                                                                                     |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Better Auth's migration, MySQL 8.0 and 8.4            | **No**                                                                                           |
| Better Auth's migration, PostgreSQL                   | Yes                                                                                              |
| Better Auth's migration, SQLite                       | Yes, but only enforced if `PRAGMA foreign_keys` says 1. With `bun:sqlite` it does not by default |
| Drizzle on PostgreSQL and MySQL, Prisma on PostgreSQL | Yes, unless you use something like `relationMode = "prisma"`                                     |

**Without them, run a job once a day,** and also after a process was killed, after the log says "Could not forget a deleted
user" or "Could not look for the author", after users were deleted by SQL, and after a backup was restored. The plugin has no
such job. First find, then clear:

```sql
-- MySQL: once for the session, or new tickets can wait for the second step.
SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED;

-- Find. This only reads.
SELECT DISTINCT t.`userId` AS id FROM `helpdeskContact` t
  LEFT JOIN `user` u ON u.`id` = t.`userId` WHERE t.`userId` IS NOT NULL AND u.`id` IS NULL;
SELECT DISTINCT t.`assigneeId` AS id FROM `helpdeskTicket` t
  LEFT JOIN `user` u ON u.`id` = t.`assigneeId` WHERE t.`assigneeId` IS NOT NULL AND u.`id` IS NULL;
SELECT DISTINCT t.`authorUserId` AS id FROM `helpdeskMessage` t
  LEFT JOIN `user` u ON u.`id` = t.`authorUserId` WHERE t.`authorUserId` IS NOT NULL AND u.`id` IS NULL;

-- Clear, for each id that was found, in the table where it was found. Repeat while it changes 1000 rows.
UPDATE `helpdeskContact` SET `userId` = NULL WHERE `userId` = ? LIMIT 1000;
UPDATE `helpdeskTicket` SET `assigneeId` = NULL WHERE `assigneeId` = ? LIMIT 1000;
UPDATE `helpdeskMessage` SET `authorUserId` = NULL WHERE `authorUserId` = ? LIMIT 1000;
```

- **SQLite:** the same without `SET SESSION` and without `LIMIT`. **PostgreSQL:** also with double quotes, and `$1` for `?`.
- **Drizzle** names the columns `user_id`, `assignee_id` and `author_user_id`, and the tables `helpdesk_contact` and so on. If
  you renamed the `user` table, use yours.
- **Run it on the primary, and stop if it finds more than you expect.** With an empty or outdated `user` table, everybody
  looks deleted. If you restore users with their old ids, do that first.
- **Do not make it one statement.** `UPDATE … WHERE NOT EXISTS (…)` removed a living user from a ticket that was reassigned
  while the statement waited, on PostgreSQL.

**You can add the foreign keys on MySQL instead.** Then no id stays, but while a user is being deleted, others can wait. Run
the job first. `user.id` and the three columns need the same type, character set and collation.

```sql
SET SESSION lock_wait_timeout = 5;
SET SESSION foreign_key_checks = 0;
ALTER TABLE `helpdeskContact` ADD CONSTRAINT `helpdeskContact_userId_fk`
  FOREIGN KEY (`userId`) REFERENCES `user` (`id`) ON DELETE SET NULL, ALGORITHM=INPLACE, LOCK=NONE;
ALTER TABLE `helpdeskTicket` ADD CONSTRAINT `helpdeskTicket_assigneeId_fk`
  FOREIGN KEY (`assigneeId`) REFERENCES `user` (`id`) ON DELETE SET NULL, ALGORITHM=INPLACE, LOCK=NONE;
ALTER TABLE `helpdeskMessage` ADD CONSTRAINT `helpdeskMessage_authorUserId_fk`
  FOREIGN KEY (`authorUserId`) REFERENCES `user` (`id`) ON DELETE SET NULL, ALGORITHM=INPLACE, LOCK=NONE;
SET SESSION foreign_key_checks = 1;
```

**Then run the job once more:** with `foreign_key_checks = 0`, MySQL does not look at rows that exist already. With 1 it copies
each table and blocks writing meanwhile. Better Auth's migration leaves these keys alone.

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
