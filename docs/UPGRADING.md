# Upgrading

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
