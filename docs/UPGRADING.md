# Upgrading

## From 0.0.3 to 0.0.4

**0.0.4 has a migration with nine new indexes and nothing else.** No table, column or value changes. 0.0.3 and 0.0.4 both
work with and without them, so the order is up to you. Without them, deleting contacts and users is slow.
`bun run test:upgrade` does this in CI with databases that the published 0.0.3 has created and filled, on every path of the
table [below](#if-the-migration-is-interrupted).

| Table                  | Indexes                                             |
| ---------------------- | --------------------------------------------------- |
| `helpdeskTicket`       | `contactId`, `assigneeId`                           |
| `helpdeskConversation` | `ticketId`, `contactId`                             |
| `helpdeskMessage`      | `conversationId`, `authorContactId`, `authorUserId` |
| `helpdeskAccessToken`  | `ticketId`, `contactId`                             |

### Before you start

- **Coming from 0.0.2?** Follow [its section](#from-002-to-003) as well. One migration does both.
- **The answer to an agent whose account is deleted while they file a ticket or write** is new. See
  [SECURITY.md](SECURITY.md#requests-that-are-under-way).
- **A custom repository** keeps working. See [PROVIDER-CONTRACTS.md](PROVIDER-CONTRACTS.md#what-changed-after-003).

### Steps

1. **Back up the database.**
2. **Migrate it:** `npx auth@latest migrate`, or `generate` and your ORM's migration. Running it again changes nothing.
3. **Replace the old processes** as described [next](#replacing-old-processes).
4. **Revoke the tokens of all accounts once,** after the last old process has stopped. The changelog has the statement.

**While an index is built, PostgreSQL blocks writes to its table:** 24 to 503 ms each at 1,000,000 messages on our machine. With
much larger tables, create the indexes yourself before you migrate, one after the other and not in a transaction. The
migration then finds them and leaves them alone. With Drizzle and Prisma, take their statements out of the migration file.

```sql
CREATE INDEX CONCURRENTLY "helpdeskTicket_contactId_idx" ON "helpdeskTicket" ("contactId");
CREATE INDEX CONCURRENTLY "helpdeskTicket_assigneeId_idx" ON "helpdeskTicket" ("assigneeId");
CREATE INDEX CONCURRENTLY "helpdeskConversation_ticketId_idx" ON "helpdeskConversation" ("ticketId");
CREATE INDEX CONCURRENTLY "helpdeskConversation_contactId_idx" ON "helpdeskConversation" ("contactId");
CREATE INDEX CONCURRENTLY "helpdeskMessage_conversationId_idx" ON "helpdeskMessage" ("conversationId");
CREATE INDEX CONCURRENTLY "helpdeskMessage_authorContactId_idx" ON "helpdeskMessage" ("authorContactId");
CREATE INDEX CONCURRENTLY "helpdeskMessage_authorUserId_idx" ON "helpdeskMessage" ("authorUserId");
CREATE INDEX CONCURRENTLY "helpdeskAccessToken_ticketId_idx" ON "helpdeskAccessToken" ("ticketId");
CREATE INDEX CONCURRENTLY "helpdeskAccessToken_contactId_idx" ON "helpdeskAccessToken" ("contactId");
```

If one of them fails, PostgreSQL leaves an invalid index with that name behind. Drop it and create it again. Better Auth's
migration refuses to start until you have.

**MySQL lets writes through.** With 1,000,000 messages, the migration took 8 to 9 s on MySQL 8.0 and 8.4, and the slowest of
about 1,000 tickets that were filed meanwhile took 80 ms.

### Replacing old processes

**Old and new processes may run next to each other, but what 0.0.4 promises only holds after the last old one has stopped.** An
old process does not know the new rules, and the new one cannot protect the database from it:

| Still running | What it can do                                                                                                                                                                                                                           |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **0.0.2**     | **Files tickets for contacts that were merged or anonymized.** If 0.0.4 erases a contact and such a ticket or its token is written after it has looked for the last time, **it stays,** without its contact if there are no foreign keys |
| **0.0.3**     | Makes others wait on MySQL when it deletes or merges. Accepts tokens that were sent to an address the account has left. Can leave the id of a deleted agent on a message                                                                 |

So with an old process around:

1. **0.0.2: do not merge, anonymize or erase contacts,** neither with the old nor with the new version. This is the same rule as
   for 0.0.3. A role without `contact:merge` and `contact:delete` enforces it.
2. **Start the new processes, and take the old ones out of the load balancer.**
3. **Drain them.** Let requests that are under way finish, stop your own jobs and consumers there too (mail, the outbox sweep),
   and then **stop the processes.** Taking away the traffic is not enough: a paused process can still commit later. Wait at
   least as long as your longest request may take, on MySQL also `innodb_lock_wait_timeout` (50 s by default).
4. **Make sure that none is left,** including preview deployments, workers and serverless functions that are still warm. The
   database's list of connections shows them (`SHOW PROCESSLIST`, `pg_stat_activity`).
5. **Then** merge and delete again, and do step 4 above.

If something was deleted while 0.0.2 was still running, erase that contact again if it still exists. For tickets whose
contact is gone:

```sql
SELECT t.id, t.scopeKey FROM helpdeskTicket t LEFT JOIN helpdeskContact c ON c.id = t.contactId WHERE c.id IS NULL;
```

PostgreSQL needs the names in double quotes. The plugin has no function for these: delete them, with their conversations,
messages and tokens, by SQL.

### If the migration is interrupted

Tested in two ways that behave differently: a statement fails, and the process is killed (SIGKILL).

| Path                                         | What stays          | What to do                                               |
| -------------------------------------------- | ------------------- | -------------------------------------------------------- |
| Better Auth: SQLite, PostgreSQL, MySQL       | Some of the indexes | Remove the cause, run it again                           |
| Drizzle on PostgreSQL, `drizzle-kit migrate` | Nothing             | Remove the cause, run it again                           |
| **Drizzle on MySQL,** `drizzle-kit migrate`  | Some of the indexes | **By hand,** [steps](#drizzle-on-mysql)                  |
| **Prisma on PostgreSQL,** `migrate deploy`   | Some of the indexes | **By hand,** [steps](#prisma). The next run says `P3009` |

There is no hurry: 0.0.3 and 0.0.4 work with some of the indexes too. Tested with Drizzle 0.45.4 and `drizzle-kit` 0.31.11,
Prisma 7.10.1, PostgreSQL 16, MySQL 8.0 and 8.4. A crash of the database server itself was not tried.

If Better Auth says that an index "does not match", you have one with that name and other columns. Rename yours.

#### Drizzle on MySQL

MySQL keeps every statement that has run, and Drizzle only records a migration when all of them have.

1. Remove the cause of the error, and keep a copy of the migration file.
2. See which indexes exist:

   ```sql
   SELECT DISTINCT index_name FROM information_schema.statistics
     WHERE table_schema = DATABASE() AND index_name LIKE 'helpdesk%_idx';
   ```

3. In the file, delete each `CREATE INDEX` whose index exists, together with its `--> statement-breakpoint`. Change nothing
   else. An index that was in the way because you had already created it can stay: MySQL may refuse to drop it, because a
   foreign key uses it by now.
4. `npx drizzle-kit migrate`.
5. **Put the original file back,** or new databases will lack what you deleted. `npx drizzle-kit migrate` has nothing to do
   then.

#### Prisma

1. Remove the cause of the error.
2. Write down what is missing, **and read it.** It should be nothing but `CREATE INDEX`. If other changes of your schema
   are waiting, take them out.

   ```bash
   npx prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script --output rest.sql
   ```

3. Run it, tell Prisma, and check:

   ```bash
   npx prisma db execute --file rest.sql
   ```

   ```bash
   npx prisma migrate resolve --applied <name of the migration>
   ```

   ```bash
   npx prisma migrate deploy
   ```

### Going back to 0.0.3

Deploy it and leave the indexes where they are. 0.0.3 works with them, and deletes faster too. What it did not do right before,
it does not do right then: see the table [above](#replacing-old-processes).

## From 0.0.2 to 0.0.3

**0.0.3 needs a database migration.** It is additive: one new table (`helpdeskCounter`), new columns that are optional
or have a default, and two indexes. No existing value is changed. `bun run test:upgrade` does this in CI with databases
that the published 0.0.2 has created and filled: Better Auth's own migration on SQLite, PostgreSQL and MySQL, Drizzle on
PostgreSQL and MySQL, and Prisma on PostgreSQL.

### Before you start

- **Custom roles:** a role with `conversation:read` and no `ticket:read` can no longer open conversations. Add
  `ticket:read`, or one of the new [narrower permissions](PERMISSIONS.md#restricted-agents).
- **A role built from `HELPDESK_PERMISSIONS`,** for example `HELPDESK_PERMISSIONS.filter((p) => p !== "helpdesk:admin")`,
  gets all eight new permissions, and so may merge, delete and export contacts. The same goes for a role made from
  `DEFAULT_ROLES.admin`. List its permissions instead.
- **The built-in `agent`** gets `contact:update`, and so does a role made from `DEFAULT_ROLES.agent`. Define your own `agent` role if yours must not correct contacts.
- **A custom role called `restricted`** keeps your definition. It replaces the new built-in one.
- **A custom repository** has to implement the new methods. The plugin refuses to start and names the first missing one.
  See [PROVIDER-CONTRACTS.md](PROVIDER-CONTRACTS.md#what-changed-in-003).
- **Hooks that use the `repository`** they are given: `contacts.list` leaves out merged and anonymized contacts,
  `contacts.update` needs the `version` you read, and `tickets.create` needs a `number`.
- **A realtime provider** also receives `contact.updated`, `contact.merged`, `contact.deleted` and `contact.exported`. Their
  `data` has no `ticketId`.
- **`resolveRoles` and `canSubmit`** now get the user's row from the database instead of the copy in the session. Fields
  with `returned: false` are there now. A rule that relied on their absence has to be checked.
- **`expectedVersion`:** opening a conversation now raises the ticket's version, as a message always did. A version read
  before that is answered with `TICKET_CONFLICT`.

### Steps

1. **Back up the database.**
2. **Migrate it, before you deploy the new version:** `npx auth@latest migrate`, or `generate` and your ORM's migration.
   0.0.2 keeps working on a database that was upgraded like this, so nothing has to stop for it.
3. **Deploy 0.0.3** to every instance.
4. **Number the existing tickets.** Until then their `number` is `null`, and tickets filed in the meantime get the lower
   numbers. If the order matters to you, do this before you let traffic in.

   ```ts
   let result: { numbered: number; done: boolean };
   do result = await auth.api.numberHelpdeskTickets({ body: { limit: 500 } });
   while (!result.done);
   ```

   Each scope is numbered from 1, oldest ticket first. You can stop it, repeat it, and run it in several processes.
   Run it once more after the last 0.0.2 instance is gone: tickets that it filed have no number.

5. **Only then** merge or delete contacts. `admin` may do both from the start, so tell your admins to wait.
   If your mail provider delivers mails again, also wait until it has given up on those from before the upgrade. A mail
   that 0.0.2 filed is only recognized while its contact has the same address, and would become a second ticket.
6. **Clear old error messages** in the outbox if you delete people for privacy reasons. See
   [SECURITY.md](SECURITY.md#deleting-personal-data).

**After the first merge or deletion, no instance of 0.0.2 may write any more,** neither at that moment nor later. It does
not know that a contact was merged or anonymized, and still files tickets for it. Such a ticket stays with the merged
contact: its customer does not find it, and an export of the contact it was merged into does not contain it. Erasing that
contact does delete it, and both kinds of deletion end its access tokens.

### Going back to 0.0.2

This is for databases that 0.0.2 created and you upgraded. For one that 0.0.3 created, see
[below](#a-database-that-003-created).

Leave the new columns and the table where they are; 0.0.2 ignores them. After that:

- Agents with the role `restricted` have no access, because 0.0.2 does not know the role.
- It shows merged and anonymized contacts like any other, and lets agents file tickets for them. **If you have merged or
  deleted contacts already, going back is only safe with your backup,** or if nobody files for those contacts.
  The tickets stay where the merge put them.
- Merging, anonymizing and erasing cannot be undone. Only your backup has the earlier state.
- New tickets get no number. Run step 4 again after the next upgrade.

### A database that 0.0.3 created

0.0.2 was never meant to run on it. If Better Auth's own migration created it (`npx auth migrate`), 0.0.2 cannot add
contacts: the column `helpdeskContact.version` is required, 0.0.2 does not know it, and Better Auth writes a column's
default only when it adds the column to an existing table. 0.0.3 always writes the value, so it is not affected.

If you need 0.0.2 on such a database, for example in a staging environment, give the column its default first:

```sql
-- PostgreSQL
ALTER TABLE "helpdeskContact" ALTER COLUMN "version" SET DEFAULT 0;
-- MySQL
ALTER TABLE `helpdeskContact` ALTER COLUMN `version` SET DEFAULT 0;
```

SQLite cannot change a default. Create the database with 0.0.2 there and upgrade it. The schemas that `npx auth generate`
writes for Drizzle and Prisma contain the default.

## From 0.0.1 to 0.0.2

No table, column or index changes, so the database needs no migration. Two things outside it may need attention:

- **Custom roles without `ticket:read`.** 0.0.1 did not ask for it on writes, and so showed tickets to roles that must
  not read them. A role with `ticket:create`, `ticket:update`, `ticket:assign`, `conversation:create`, `message:create`
  or `message:create-internal` needs `ticket:read` too, or since 0.0.3 one of the narrower permissions.
- **Clients that keep a cursor** across the upgrade have to load the first page again.
