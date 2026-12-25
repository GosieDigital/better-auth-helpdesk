# 10. Erasing and purging happen in recorded steps

**Approved in principle, all of it: erasing a contact on 2026-12-23; the tenant value, registration, custom repositories (D10 to D12), and then the
[address of inbound mail and forms](#mail-and-forms-that-were-under-way) (D13, D17), [realtime channels](#realtime-channels) (D15), and the [refusal of mixed spellings](#spellings-of-an-id) (D14, D18) on 2026-12-25. That is a direction, not
a permission to implement.** Nothing is implemented. Decided as well: migration before deployment, the answers for unverified purges and repeats, 30 days for records, and that a purge
refuses an organization that exists, see the [plan](../0.0.4-IMPLEMENTATION-PLAN.md#decision-log). What it costs: [size](../0.0.4-IMPLEMENTATION-PLAN.md#size).

All results come from a throwaway prototype, see the audit's rounds
[two](../audits/0.0.4-audit.md#second-round-evidence-for-the-revised-design),
[three](../audits/0.0.4-audit.md#third-round-recovery-retention-sweep-and-size),
[four](../audits/0.0.4-audit.md#fourth-round-reused-ids-and-killed-migrations),
[five](../audits/0.0.4-audit.md#fifth-round-generations-of-an-organization),
[six](../audits/0.0.4-audit.md#sixth-round-mail-channels-and-mixed-spellings) and
[seven](../audits/0.0.4-audit.md#seventh-round-the-decisions-on-d15-to-d18). The fifth replaced the comparison of creation dates by a
[tenant value](#which-organization-is-it) of its own.

## Problem

0.0.3 erases a contact in one transaction. Prisma's default limit of 5 seconds ends that for 10,000 tickets, and MySQL makes others
wait ([HD-05](../audits/0.0.4-audit.md#hd-05)). A purge fails or leaves data when somebody writes at the same time
([HD-01](../audits/0.0.4-audit.md#hd-01)). Splitting the work is only acceptable if a half-finished deletion is recorded, invisible,
closed to new data, and finished without anybody remembering it.

## Decision

A deletion is a row in a new table, `helpdeskDeletion`. It exists from the moment the deletion is accepted, and the same transaction
closes the contact or the organization.

### States

| State         | Meaning                                                 | Leaves it by                                |
| ------------- | ------------------------------------------------------- | ------------------------------------------- |
| `pending`     | Recorded and closed. Nobody is working on it            | A claim                                     |
| `in_progress` | Claimed until `availableAt` (60 seconds, renewed often) | The end, an error, or the lease running out |
| `failed`      | The last attempt ended in an error. `lastError` says it | A claim, once `availableAt` has passed      |
| `completed`   | Verified: nothing is left                               | Removal after 30 days, or a new purge       |

`failed` is not final. The sweep tries again after half the deletion's age, at least 10 seconds and at most one hour, without a last
attempt: giving up would mean keeping data that somebody asked to have erased.

### Table

| Column                     | Content                                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------------- |
| `scopeKey`                 | The tenant                                                                               |
| `deletionKey`, unique      | SHA-256 of `<scopeKey>#<contactId>`, or of `<scopeKey>#` for the organization            |
| `contactId`                | For the work. Empty for an organization. No foreign key. **Emptied at completion**       |
| `actorId`                  | Who asked. For the event if somebody else finishes the work. **Emptied at completion**   |
| `status`, `attempts`       | See above. `attempts` is also the fence against a worker that lost its lease             |
| `availableAt`              | End of the lease, time of the next attempt, or, once completed, when the row is removed  |
| `lastError`                | The error's code or name, at most 64 characters. Never its message, which may quote data |
| `createdAt`, `completedAt` | Times                                                                                    |

Indexes: (`status`, `availableAt`) for the sweep, (`scopeKey`, `status`) for lists. Two more columns, `helpdeskCounter.state` and
`helpdeskCounter.organizationId`, close an organization and find everything that was ever stored under its id. `organization.helpdeskTenant` says
[which organization it is](#which-organization-is-it). The migration is described in the [plan](../0.0.4-IMPLEMENTATION-PLAN.md#migration).

## Erasing a contact

1. **Ask.** `beforeContactDelete` runs. If it refuses, nothing has happened.
2. **Start,** one short transaction:
   - Tickets that 0.0.2 filed under merged contacts move to the contact. This comes first, see [lock order](#lock-order).
   - The contact and those merged into it lose name, address, user and identity key, and get `deletedAt`. If their number is not what
     the hook was shown, everything is rolled back (`CONTACT_CONFLICT`).
   - Their tokens are deleted, and the deletion is recorded.
3. **Claim.** Guarded by `attempts` and `availableAt`, so only one worker wins.
4. **Steps.** Each is one transaction with at most 100 tickets or 1,000 messages. It locks the tickets by writing to them, checks the
   claim and renews the lease, reads the children, and deletes them. When no ticket is left, the same happens for rows that point to
   the contact without a ticket, and for merged contacts.
5. **Finish,** one transaction: check the claim, [verify](#what-completed-means), set `completed`, empty `contactId` and `actorId`, delete
   the contact, write the event.

A request works for at most 20 seconds plus the step it is in. Then it answers `DELETION_PENDING`, and the sweep does the rest.

`anonymize` stays one transaction. It deletes no tickets.

### Nothing new gets in

From the commit of the start:

| Attempt                                         | Stopped by                                                                                                                                                  |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New ticket, token, merge or change of contact   | They lock the contact and require `deletedAt` to be empty (as in 0.0.3)                                                                                     |
| Use of a token                                  | The tokens are gone, and the contact is checked on each use                                                                                                 |
| Message, conversation or change of a ticket     | They lock the ticket, then look for an unfinished deletion, and roll back                                                                                   |
| Reading a ticket, its conversations or messages | The same check after reading the ticket: "not found", as for a ticket of others                                                                             |
| Lists                                           | Leave out contacts with an unfinished deletion                                                                                                              |
| Export                                          | `DELETION_PENDING`                                                                                                                                          |
| A write that began before the start             | If it holds the contact, the start waits for it. If it holds a ticket, the step that deletes the ticket waits for it and only then reads what belongs to it |

**Why this is safe:** every write that can add data takes a lock that the deletion also needs, and looks for the deletion after it has the lock. So it
either sees the deletion, or it is finished before the step reads. There is no moment in between, and no waiting time that we hope is
long enough.

**Two rules for the implementation.** Without them the guarantee is lost:

- **In a step, lock the tickets before the first read.** On MySQL, a transaction keeps seeing the state of its first read. The ids
  are therefore looked up before the transaction starts.
- **The list must not fail open.** Better Auth's `findMany` returns 100 rows if no limit is given. A list reads up to 1,000 unfinished
  deletions of its tenant and refuses with `DELETION_PENDING` if there are more.

### Requests at the same time, and repeats

- **The unique `deletionKey` serializes them.** One start succeeds. The others join: if the deletion is claimed, they get
  `DELETION_PENDING` (409).
- **A success answer is only given for `completed`.** Never for "accepted".
- **Asking again within 30 days after completion is a success,** because the record still exists. Later it is 404, as always in 0.0.3.
- **`TOO_MANY_DELETIONS` (429) means "not accepted".** Nothing was recorded and nobody will continue it. It is a different code so that no
  caller takes it for `DELETION_PENDING`, which means "accepted and not finished".
- **A step can run twice.** It deletes what is there, so the second run finds less.

### Hook and event

- **`beforeContactDelete` runs once per request that could start the deletion,** never when it is resumed. Two first requests at the same
  moment each run it, as today. **A legal hold can stop a deletion before the start, not afterwards:** by then the name is gone.
- **`contact.deleted` is written in the finish transaction.** Not before, because it commits together with the verification. Not twice,
  because only the owner of the claim gets there, and `completed` cannot be claimed. Its delivery is "at least once" with the same
  id, like every event.

### Merged contacts

They are part of the start, so they are closed at the same moment. They keep their row until the last steps, because messages name
them as authors. Each is deleted before the contact is.

## Which organization is it

An organization id is not enough. Better Auth gives random ones by default, but a host can set them, and restore or reuse them. Two organizations
can then have the same id **and the same creation date**. No comparison of dates can tell them apart, and dates of different hosts differ anyway.

**Decision: each organization gets a random value of its own, the tenant value, and it is part of every key we store.** One exception: those that
adopt the data of 0.0.3 all have the value `legacy`. It is unique only together with the id.

- **Better Auth writes it itself,** in the same `INSERT` as the organization, through its documented `additionalFields`:

  ```ts
  organization({ schema: { organization: { additionalFields: helpdeskOrganizationFields } } })
  ```

  The field has a random default and is `input: false` and `returned: false`: clients cannot set it, and Better Auth does not show it. The plugin refuses to start in
  organization mode without exactly this object. **The value is an address, not a secret.** Agents see it in the name of their realtime channel, and it can be in a mail address.
  Knowing it permits nothing.
- **The key of all our rows** is `organization#<tenant value>:<organization id>`. Whatever belongs to an earlier organization has another key. It cannot
  be found by a request for the later one, and a late write for the earlier one cannot land in the later one.
- **No clock takes part.** Skew of any size and in both directions changes nothing.

| Situation                                                          | Behavior                                                                                                    |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Id used again, with or without a purge before                      | The new one starts empty, at ticket number 1, at once                                                       |
| Same id **and** same creation date                                 | The same                                                                                                    |
| A request that began for the old one ends after the new one exists | Its write goes to the old key or is refused. Never into the new one                                         |
| Inbound mail for the old one arrives after the new one exists      | `ORGANIZATION_MISMATCH`, nothing is stored. See [below](#mail-and-forms-that-were-under-way)                |
| An event of the old one is published after the new one exists      | It goes to the old one's [channel](#realtime-channels), which nobody of the new one can hear                |
| A purge meant for the old one arrives late, or again               | `ORGANIZATION_EXISTS`, nothing is deleted                                                                   |
| The organization has **no** tenant value                           | **Refused** (`SUBMISSION_NOT_ALLOWED`, `HELPDESK_FORBIDDEN`) until it is [registered](#registration)        |
| The very same row is restored, with its tenant value               | It is the same organization. If it was purged, it is refused until it is [registered](#registration) as new |

### Registration

Rows without a tenant value exist after the upgrade, and whenever something other than Better Auth inserts an organization. The plugin cannot know
whether such an organization is the one that stored data under this id before. **So it does not guess.** It refuses everything until the host says it, on the server only:

| `registerHelpdeskOrganization`     | Meaning                                                                            |
| ---------------------------------- | ---------------------------------------------------------------------------------- |
| `{ organizationId, adopt: true }`  | "What 0.0.3 stored under this id is this organization's." Possible **once** per id |
| `{ organizationId, adopt: false }` | "It is a new one." It starts empty, and the old data stays out of reach            |

- **The old data can be adopted once.** A second organization with this id cannot adopt it again, also not after a purge. The organization is marked first and
  its [gate](#purging-an-organization) opened second. If the process dies in between, the next request or the same call again completes it, without a transaction and
  with any repository. If a purge closes the gate in between, the mark is taken back, and the organization can still be registered as new.
- **`adopt: true` is an assertion by the host, not a check of ownership.** The plugin does not verify it, and cannot reconstruct who owned what before the upgrade. If the first organization is deleted in the very moment of its adoption, or before the call arrives, and the host then adopts for the
  next one, the next one gets the old data. The plugin has nothing that could show it.
- **Register directly after the upgrade, not later from a job.** It is the host's word for the organization that has the id **now**. If the id changed hands in
  between, the call gives the old data to the wrong one.
- **Calling it again is safe,** and changes nothing for an organization that works. It answers `registered: true` if the organization has what was asked for.
- **An organization that was purged and then restored** gets a new tenant value with `adopt: false`. Its old gate stays closed, and nothing comes back.
- **One that has a tenant value of its own can never adopt.** The value proves that the old data is not its own.
- **`ORGANIZATION_REQUIRED` means that the organization changed during the call,** or that the read came from a replica that lags. Ask again.
- **What the plugin cannot repair:** if an id was used again **before** the upgrade, 0.0.3 may already have mixed the data of both. Nothing in the
  database says which row belongs to which, and nothing can separate it automatically. `adopt: true` then takes **all** of it, also what customers wrote to the other organization.

**Which one is right,** per organization. The host has to know it from its own records, for example a log of deleted organizations or its billing:

| What the host knows                                                                                                     | Call                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| The id has belonged to this organization only, since the helpdesk was first used                                        | `adopt: true`                                                                                                                     |
| Another organization had this id before, and its helpdesk was purged under 0.0.3 before this one existed                | `adopt: true`, unless 0.0.3 reported an error or requests were still running during that purge (HD-01)                            |
| Another organization had this id before, and was not purged, or that is not certain                                     | **`adopt: false`. Adopting is unsafe:** it shows its tickets, contacts and messages to this one                                   |
| Another one had, or has, an id that differs only in case, and the columns [had to be repaired](#repair-of-such-columns) | **`adopt: false`**                                                                                                                |
| This organization was created after the upgrade, by SQL or an import                                                    | **`adopt: false`**                                                                                                                |
| The host cannot tell                                                                                                    | **`adopt: false`.** The old rows stay stored and out of reach. Somebody can look at them with SQL. Adopting later is not possible |

Better Auth creates random ids unless the host sets them. Who has never set, imported or restored an organization's id, and does not use serial ids that a database
can give out again, is in the first row.

### Spellings of an id

MySQL compares text without regard to case and trailing spaces, so it finds an organization under another spelling. We therefore use the id that the
database returned, never the one that was sent, and compare the tenant value, not the key, to decide whether an organization is alive. **A purge
touches only what is stored under exactly the id it was given.** Another spelling answers `success: false`. Otherwise, on a host whose `organization.id` is case-sensitive and
whose other columns are not, purging `ACME` would have deleted the living `acme`.

**One setup is not supported, and is refused as a whole (D14):** `organization.id` tells `acme` from `ACME`, and a `scopeKey` column of ours does not. With data of 0.0.3, whose
keys contain only the id, the two organizations then share their rows: each sees the other's, and erasing a contact of one can make a contact of the other anonymous.

**This is refused for the columns alone (D18),** also if no two ids collide, all of them are random, and there is no data of 0.0.3. The plugin cannot see ids of deleted organizations, and the next one may
bring a collision. Whoever has such columns must [repair them](#repair-of-such-columns) **after the migration and before the first process with 0.0.4.** Not earlier: `helpdeskDeletion` does not exist yet, and would be created with the wrong collation.

| Column                                                                                                                                                                       | Compared with     | How                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `organization.id`                                                                                                                                                            |                   | Better Auth's own                                                                                                                                                      |
| `scopeKey` in `helpdeskContact`, `helpdeskTicket`, `helpdeskConversation`, `helpdeskMessage`, `helpdeskAccessToken`, `helpdeskOutbox`, `helpdeskCounter`, `helpdeskDeletion` | `organization.id` | **Checked,** each table that has a row                                                                                                                                 |
| `numberKey`, `dedupeKey` (tickets and messages), `identityKey` (contacts), `deletionKey`                                                                                     |                   | **Not checked.** The repair includes them. They contain the id, or are unique within one organization: with another collation, a new row can be refused as a duplicate |
| `organizationId` in `helpdeskCounter`                                                                                                                                        | `organization.id` | **Not checked.** The repair includes it. A purge searches by it and then compares each key exactly, so another collation only makes it look at more rows               |
| `organizationId` in Better Auth's `member`, `team` and `invitation`                                                                                                          |                   | **Not checked.** Better Auth itself depends on it, and its foreign keys demand the same collation on MySQL                                                             |

- **How:** by behavior, not by the names of collations. It takes the id of an organization that exists, changes one letter to the other case, and looks for that. It prefers ASCII letters, and takes `i` only if there is no other ASCII letter, because
  databases disagree about the rest. An id such as `жук` is therefore judged by its own letters only if no other organization among those looked at has an ASCII letter. If the same organization is found, the column ignores case, and so nothing can go wrong. If not, it does the same with a stored `scopeKey` of each of our tables. If one of those is
  found, the two disagree.
- **When, 1: in front of every operation,** and of the hooks on Better Auth's users, until the answer is clear. Not in Better Auth's `init`, because the tables may not exist when it generates or migrates the schema.
- **When, 2: with the id of each organization that a request is about,** as soon as it is known to exist, unless the answer is clear already. So for an id with an ASCII letter other than `i`, the answer never depends on what other organizations are called.
- **When, 3: once more before anything is destroyed or taken over,** in the same process: erasing, making anonymous, merging, purging, registering, adopting. A table may have been empty the first time. Only if both columns ignore
  case, nothing can have changed.
- **What is refused:** everything in organization mode. Registering, adopting, purging, erasing, making anonymous, merging, changing, reading, mail, forms, numbering and the sweep fail with an error that names
  the column. The hooks on users write nothing and log it. An address that was changed meanwhile still opens nothing, because tokens are checked on each use. A user that is deleted meanwhile leaves
  their id in the contact, unless a foreign key removes it.

**If the database cannot tell:**

| Situation                                                           | What happens                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| None of our tables has a row                                        | The operation runs, there is nothing that it could harm. Almost always it writes the counter first. If the counter's column ignores case, **even this first ticket or registration is refused,** and only an empty counter stays                                                                                                                            |
| Only the column of a table without rows is wrong                    | The operation runs, also an erasure while `helpdeskDeletion` is empty: it uses the exact id and touches nothing of another organization. With the first row, everything that destroys is refused, after a restart everything else, too, and **an erasure that is not finished then waits for the repair.** So the repair must include all tables, see below |
| Our columns ignore case, and no organization has a letter in its id | Organizations with numbers as ids work, because their keys have no case. **A purge of an id with a letter is refused:** "organization.id may not". It can be repeated as soon as any organization with a letter in its id exists                                                                                                                            |
| The sweep, in that same situation                                   | It continues deletions that were recorded. Each was checked before it was recorded                                                                                                                                                                                                                                                                          |

The third row also concerns a healthy MySQL host (not accepted as a lasting limit, [a task of M4](../0.0.4-IMPLEMENTATION-PLAN.md#m4-organizations-tenant-value-and-purge)): **if its last organization is deleted, a process that did not look before refuses the purge until there is another organization.** Each process looks for itself, so this concerns restarts, serverless functions and jobs of their own. The answer is an error (HTTP 500) with that text and without a code. Refusing it is the price for never destroying on a guess. Better Auth's random ids have letters.

**What it costs, measured on MySQL:** nothing with random ids, once the answer is clear (7 reads for a list, 10 the first time). With numbers as ids that are not `"serial"`, the answer never becomes clear: 16 reads for each list, three of them up to 100 organizations. With empty tables 34.

- **Not refused:** both columns compare the same way, or only Better Auth's ignores case. With `generateId: "serial"` nothing is checked, because the ids are numbers.
- **Not detected:** the columns above that are marked so. A table that was empty at the check, for reading and writing, until something is destroyed or the process starts again. Columns that differ only in how they treat accents or trailing spaces.
  Two columns that both ignore the case of ASCII letters, of which only ours ignores that of others.
- **Refused although it would be safe** (a task of M4 as well)**:** columns that compare alike, while no organization that is looked at has an ASCII letter in its id, and the database does not know the case of its letters. That is `NOCASE` in SQLite, but also a healthy MySQL host with only, for example, Georgian ids, and
  an id whose only ASCII letter is `i` with a Turkish collation. Nothing has to be repaired then: **one organization with another ASCII letter in its id resolves it.** Better Auth's random ids always have one, except by an extreme chance.
- **A custom repository is not looked at:** the contract demands exact keys, and the plugin cannot look into its tables. The checks of each key before a purge, described above, still apply.

#### Repair of such columns

There is no automatic one, and the plugin changes no collation. For MySQL, first look at `organization.id`:

```sql
SELECT COLLATION_NAME FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'organization' AND COLUMN_NAME = 'id';
```

If it ends in `_ci`, there is nothing to repair, and if organizations are refused nevertheless, see "Refused although it would be safe" above. If it returns no row, or `NULL` (a binary column), or if you renamed models or fields (`schema` of the plugin, `@map` in Prisma): these queries do not fit, compare the columns by hand. Otherwise:

```sql
SELECT CONCAT('ALTER TABLE `', c.TABLE_NAME, '` MODIFY `', c.COLUMN_NAME, '` ', c.COLUMN_TYPE,
  ' CHARACTER SET ', o.CHARACTER_SET_NAME, ' COLLATE ', o.COLLATION_NAME,
  IF(c.IS_NULLABLE = 'NO', ' NOT NULL', ' NULL'), ';') AS statement
FROM information_schema.COLUMNS c
JOIN information_schema.COLUMNS o
  ON o.TABLE_SCHEMA = c.TABLE_SCHEMA AND o.TABLE_NAME = 'organization' AND o.COLUMN_NAME = 'id'
WHERE c.TABLE_SCHEMA = DATABASE() AND c.TABLE_NAME LIKE 'helpdesk%'
  AND c.COLUMN_NAME IN (
    'scopeKey', 'numberKey', 'dedupeKey', 'identityKey', 'deletionKey', 'organizationId',
    'scope_key', 'number_key', 'dedupe_key', 'identity_key', 'deletion_key', 'organization_id')
  AND RIGHT(c.COLLATION_NAME, 3) = '_ci' AND RIGHT(o.COLLATION_NAME, 3) <> '_ci';
```

**It changes nothing. It lists one statement for each column that ignores case while `organization.id` does not.** An empty answer means "nothing to repair" **only if it looked at the right columns.** This must return 8, one for each of our tables, with the names of Better Auth and Prisma as well as those of Drizzle:

```sql
SELECT COUNT(*) FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'helpdesk%' AND COLUMN_NAME IN ('scopeKey', 'scope_key');
```

1. Stop everything. Back up. **Migrate to 0.0.4 first,** then run the query, before any process with 0.0.4 starts.
2. Look at the statements and run **all** of them. They keep the type and `NOT NULL`, which a plain `MODIFY` would lose, but not defaults or comments that you added yourself. They rebuild the tables, which takes time and blocks writing. Then run the query again: it must return no rows.
   **`scopeKey` alone is not enough:** the unique `numberKey` would go on treating the ticket numbers of both as one, and new tickets would fail. On PostgreSQL, compare and change the same columns by hand.
3. **Decide by the ids, not by the rows.** Were there ever two organizations, **living or deleted,** whose ids differ only in case? Better Auth's own random ids practically never do. For deleted ones, only the host's own records
   can tell. No query can: a contact may be stored for one of them and its only tickets for the other, and then no table shows both spellings.
4. **Certainly not:** done. Register as usual.
5. **Yes, or not known: register those with `adopt: false`.** Their data may be mixed, and nobody can separate it automatically. Somebody who wrote to both has one contact, stored for one of them, and both used one ticket
   counter. They start empty, and the old rows are out of reach. With `adopt: true`, new tickets can fail because their number is taken, and a contact that is stored for the other one can neither be read nor erased by the
   one that has its ticket.
6. **To delete the old rows,** call `purgeHelpdeskOrganization` with `previous: true` for each spelling. With foreign keys, the first can fail, because a ticket of the other one still needs its contact. **Repeat both until each has
   answered `verified: true`.** Until the time for the retry has come, the answer is `DELETION_PENDING`.

Steps 1, 2 and 4 were tested with exactly this query on MySQL 8.0 and 8.4, from a 0.0.3 database to erasures and a restart afterwards. With the names of Drizzle, only the queries and the statements were tested. Steps 5 and 6 on MySQL 8.0 without foreign keys, with data written by 0.0.3. **Changing the columns on PostgreSQL was not tested.** Step 6 with foreign keys on PostgreSQL and SQLite, with rows made for the test.

## Purging an organization

**A purge deletes. It is not a reset.** An organization that still exists in Better Auth is refused with `ORGANIZATION_EXISTS` (409), and nothing is
deleted, not even what an earlier one left. 0.0.3 emptied it. A reset would be a different operation with its own authorization, and is not part of 0.0.4.

`{ organizationId, previous: true }` deletes only what **earlier** organizations with this id left, while the present one lives. Without it, their data
could never be deleted once the id is in use again. It is refused if the present one is not registered, because the old rows may be its own.

Better Auth deletes the organization, and we cannot make its transaction include ours or lock its rows from a plugin. So the purge has
its own gate, one for each tenant value.

1. **Find** every tenant value that ever stored something under this id. For each:
2. **Read the gate, then the organization.** In this order. If the organization exists, stop.
3. **Close the gate, only if it is still as it was read,** and record the deletion, in one transaction. Whoever adopts the old rows in between
   changes the gate, so the purge starts over instead of deleting what is now alive.
4. **Steps** as above, for tickets, orphaned rows, records of erased contacts, and events, then contacts. A contact is locked,
   its tickets are looked for once more, then it is deleted.
5. **Finish:** lock the gate, verify, set `completed`.
6. **Look again** until a pass finds nothing new. Another organization may have come and gone meanwhile.

**Every write that can bring the first data of a tenant takes the gate:** creating a contact, taking a ticket number, and the event of an export. It
locks the counter's row in the transaction that writes, and gets in only if it is open. **The core opens it, not the repository:** once, and only after it has seen that
this very organization exists. All other writes need an existing contact or ticket.
**A closed gate never opens again.** It does not have to: a new organization has another one.

**A write that passed the organization check long ago** meets the closed gate, or finds its contact gone. Both undo it.

| Answer                                | Meaning                                                                                        |
| ------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `{ success: true, verified: true }`   | Everything that was stored under exactly this id by organizations that no longer exist is gone |
| `{ success: false, verified: false }` | Nothing is known under this id. It may be misspelled. Or the adapter has no transactions       |
| `ORGANIZATION_EXISTS`                 | It exists, or appeared during the purge. What was already closed is finished by the sweep      |
| `DELETION_PENDING`                    | Recorded and closed, not finished. The sweep continues                                         |
| `HELPDESK_FORBIDDEN`                  | This instance does not use organizations, so it cannot tell whether one exists                 |

### Requests, events and channels of an earlier organization

- **Agents:** the membership is read by the organization id alone. So the organization is read once more afterwards, and must still be the same.
  That is one more read for each request of an agent.
- **Tokens** carry the tenant value in the row they are found by, and it is compared with the living organization on each use.
- **Realtime** and **mail:** see the next two sections.
- **Outbox handlers and hooks** still get events of an earlier one, with its `scope.tenant`. A host that keys anything by the organization id alone must look at it.
- **Better Auth's `member` rows** are not ours. If an organization is deleted with SQL and its members are left, they are members of the next one
  with this id, in Better Auth and here. Delete organizations through Better Auth.

### Realtime channels

Up to the prototype v16, channels were named after the id, by the host, and the plugin looked right before publishing whether the organization is still the same. **That cannot work:** it can be
replaced after any check. So the name itself has to be different.

- **The provider's method is `publishTo(channel, event)`.** The plugin names the channel: `<tenant value>:<organization id>`, for adopted ones `legacy:<organization id>`, without
  organizations `instance:default`. A late event goes to the old name. Nobody of the next organization can hear it, however late it is.
- **The event has no `scope` here.** There is nothing in it that a channel could be named after by the id alone.
- **With organizations, a provider with only the old `publish(event)` is refused when the plugin starts.** Its code names channels after the id, and would go on doing so silently.
- **Without organizations, `publish(event)` of 0.0.3 goes on working, unchanged and with the whole event.** There is one tenant and one channel name for ever, so no id can be used again. A provider with both is given `publishTo`. Two cases
  remain, both tested: turning organizations on later is refused at the start until the provider has `publishTo`. And if they are turned off, events that are left from before are not given to `publish`, because it would name a channel after an id. The after hooks still get them.
- **Subscribers get the name from `getHelpdeskAgent`** (`GET /helpdesk/agent/me`), in the same answer that proves that they are agents of exactly this organization. A host that authorizes
  subscriptions compares the **whole** name with it. "Starts with" is not enough: `legacy:acme` is also the start of `legacy:acme2`. Who needs more channels, for example one for each ticket, puts the addition in front,
  such as `ticket-<ticket id>-<channel>`, and compares all of it.
- **The two reads before publishing are gone.** They only made the moment shorter. Events of an organization that was deleted, or is not registered yet, are now published to its own channel, where at
  most its former agents still listen. Before, those of an unregistered one waited for its registration. Now their push is lost, the after hook still gets them. Events contain ids and no text.
- **What a host can still do wrong:** publish from an `after…` hook, which gets the whole `scope`, and use only `scope.id`. The documentation says to use `scope.tenant` too.

### Mail and forms that were under way

A mail names an organization when it is sent, and arrives later: delayed, retried by the server, or replayed. **So its address must contain the tenant value, from the moment the address is given out.**

- **`getHelpdeskAddress({ organizationId })`,** on the server, returns `{ organizationId, tenant }`. The host keeps both with whatever receives mail: in the webhook's URL, in its own table of mailboxes, or
  in the address itself. **Always both:** all adopted organizations have the tenant value `legacy`, so it alone does not say which one is meant. A reply address made in a hook takes both from `event.scope`.
- **`ingestHelpdeskTicket` and `ingestHelpdeskMessage` require `tenant` with organizations.** Missing, old or wrong: `ORGANIZATION_MISMATCH` (409), before any data of the helpdesk is read or stored. It never
  falls back to the organization that has the id now.
- **The host must not look the value up when the mail arrives.** That would give every late mail to the present organization, which is what this prevents. The plugin cannot notice it.
- **The answer to the same mail never changes back to success.** Quarantine it, do not retry. `SUBMISSION_NOT_ALLOWED` means that no such organization exists, or that it is not
  [registered](#registration) yet: only the second can be repeated.
- **Organizations of 0.0.3** have the value `legacy` once they are adopted. Mailboxes that were set up before must be given the address again, after the registration.

| Case                                                                            | Result                                                     |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Late, or retried any number of times, after the id is in use again              | `ORGANIZATION_MISMATCH` each time                          |
| The same mail was filed before the deletion, and is delivered or replayed again | `ORGANIZATION_MISMATCH`. It does not return the old ticket |
| Twice while its organization lives                                              | The same ticket, as before                                 |
| While no organization has the id                                                | `SUBMISSION_NOT_ALLOWED`                                   |
| The organization is replaced while the mail is being filed                      | Stored under the old key or refused. Never in the new one  |
| An answer in a conversation of the old one                                      | `ORGANIZATION_MISMATCH`                                    |

**A form that somebody opened for the old one (D17)** follows the same rule. `createHelpdeskCustomerTicket` requires `tenant` with organizations, for visitors and for those who are signed in.

- The host puts the answer of `getHelpdeskAddress` into the page **when it renders the form,** and the form sends both values back. It must not look the value up when the form arrives.
- Missing, old or wrong: `ORGANIZATION_MISMATCH`, before `canSubmit` is asked and before any data of the helpdesk is read or stored. It does not depend on the host's own check.
- **So everybody who may open the form can see the tenant value.** It is an address and no secret, and it proves nothing. It is also part of the channel's name: **a channel is protected by the host's check of who may
  listen, never by its name.**
- An open page of an organization that is adopted after the upgrade has no value, and is refused once. The visitor must load it again.

Reading and answering need no value: a token belongs to one tenant value, and a signed-in customer finds only what is stored for the present one.

### If the process dies

| Moment                    | State afterwards                        | Who continues                  |
| ------------------------- | --------------------------------------- | ------------------------------ |
| Before the start commits  | Nothing happened                        | The caller got no answer       |
| After the start           | `pending`, closed, invisible            | The next sweep                 |
| Between or during steps   | `in_progress`. The open step rolls back | The next sweep after the lease |
| Before the finish commits | `in_progress`, no event                 | The next sweep after the lease |
| After the finish          | `completed`, event stored               | The outbox delivers the event  |

Who continues is [the sweep](#running-the-sweep).

## Running the sweep

**The host is responsible for running `sweepHelpdeskOutbox`.** The plugin has no process of its own. Without the sweep, an interrupted
deletion stays unfinished until somebody repeats the request. **An unfinished deletion is not a completed erasure,** however well it is hidden.

| Question                | Answer                                                                                                                                                                           |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| How often               | **Once a minute.** Less often only delays: a crash is continued one lease (60 s) plus one interval later                                                                         |
| Work per run            | First up to `limit` events (100), then removal of up to 1,000 expired records, then deletions, those due longest first                                                           |
| Longest time            | **20 seconds in total for all deletions, plus the step that is running.** Events come before that and take as long as the host's handlers, so allow the job more than 20 seconds |
| One large deletion      | Gets 5 seconds, then the next one has its turn. It continues when all others that are due have had theirs                                                                        |
| Several at once         | Safe, on any number of instances. Each deletion is claimed by one. No leader is needed. More of them means more load on the database, not more safety                            |
| Platform stops it early | Like a crash. Finished steps stay, and the lease runs out after 60 seconds. One step took at most 0.1 s in our measurements                                                      |
| Retry                   | After an error, half the deletion's age, from 10 seconds to one hour, without end. A success or the end of a time slice does not count as an error                               |

Measured: 500 deletions of 5 tickets each took four processes 3.7 s on PostgreSQL and 5.0 s on MySQL, one process on SQLite 3.1 s. Each had
exactly one event. 60,000 tickets on MySQL: the request answered after 20.1 s, one sweep of 17.9 s finished it.

### What to monitor

`listHelpdeskDeletions` returns up to 100 unfinished deletions of all tenants, oldest first. 100 rows mean "100 or more".

| Signal                                                | Warning        | Critical   | What it usually means                                     |
| ----------------------------------------------------- | -------------- | ---------- | --------------------------------------------------------- |
| Age of the oldest (`createdAt`)                       | 15 minutes     | 1 hour     | Not erased yet. The most important signal                 |
| `availableAt` lies in the past                        | 5 minutes      | 15 minutes | **The sweep does not run,** or cannot keep up             |
| `status` is `failed`                                  | Twice in a row | 1 hour     | `lastError` says why                                      |
| Number of rows                                        | 50             | 100        | Backlog. Look at the age before adding workers            |
| Time since the last sweep that returned, in your cron | 5 minutes      | 15 minutes | The only signal that also works if the database is silent |
| `TOO_MANY_DELETIONS` answered                         | Once           |            | An erasure was **not** accepted and must be asked again   |

The thresholds are recommendations, not measurements. **`attempts` is no signal:** each time slice of a large deletion counts as one.

### If a deletion keeps failing

- It stays closed, invisible and in the list, and is tried once an hour. It holds up no other deletion (15 failing ones first in line: one sweep
  finished the 20 behind them).
- `lastError` is the database's code, or `NOT_EMPTY`: nothing was left to delete and yet the verification found something. Then somebody has to
  look, usually at a custom repository or at rows written past the plugin.
- **The host decides when to tell the person** that the erasure is late. The plugin does not know the deadline that applies.
- After the repair, the next attempt can be an hour away. Ask for the erasure again once `availableAt` has passed, or wait.

### If many are waiting

- **At 500 unfinished deletions in a tenant,** erasing another contact is refused with `TOO_MANY_DELETIONS` (429). The contact stays as it is.
  Requests at the same moment can exceed the 500 by as many as there are. Other tenants are not affected.
- **Retrying it is safe and is the caller's job.** Nothing is queued. Keep the request in a list of your own, wait at least a minute, longer after each
  refusal, and ask again. `beforeContactDelete` runs again each time. Asking again for a contact whose erasure **is** recorded is never refused with this
  error. If it stays at 500, look at `lastError`: usually the same fault stops all of them.
- **At 1,000,** the tenant's ticket lists refuse with `DELETION_PENDING`, because they could no longer leave out all of them. The first limit is
  there so that this is not reached. Single tickets can still be read.
- **Purges are always accepted.** An organization has only one.
- Lists get slower meanwhile: with 500 unfinished, 9 ms on PostgreSQL and 22 ms on MySQL (median) instead of about 3 ms.

## What completed means

A deletion is `completed` only if one transaction, holding the claim (and the gate, for an organization), found **no row** here:

| Table                  | Contact                        | Organization |
| ---------------------- | ------------------------------ | ------------ |
| `helpdeskTicket`       | `contactId`                    | Any row      |
| `helpdeskConversation` | `contactId`                    | Any row      |
| `helpdeskMessage`      | `authorContactId`              | Any row      |
| `helpdeskAccessToken`  | `contactId`                    | Any row      |
| `helpdeskContact`      | `mergedIntoId`; itself deleted | Any row      |
| `helpdeskOutbox`       | See below                      | Any row      |

Children of tickets that carry no contact, such as an agent's message, are deleted with the ticket in the same transaction, after its
lock. That is why "no ticket" includes them.

### What may remain, and why

| Remains                                 | Why it may                                                                                        |
| --------------------------------------- | ------------------------------------------------------------------------------------------------- |
| The deletion's record, for 30 days      | See [Retention](#retention-of-records)                                                            |
| Events of the contact, until delivered  | Contain ids only, by rule. A dead event stays until the host deletes it. A purge deletes them too |
| The counter of a deleted organization   | Permanent: its id and the number 0. See    [Retention](#retention-of-records)                     |
| Text that **others** wrote elsewhere    | If an agent quotes the person in another customer's ticket, nothing connects it to the contact    |
| Backups, logs, replicas, search indexes | Outside the plugin. The host's responsibility                                                     |

## Retention of records

Three records are easily confused:

|               | Completed deletion of a contact           | Closed organization (tombstone)                 | The host's own list of erasures              |
| ------------- | ----------------------------------------- | ----------------------------------------------- | -------------------------------------------- |
| Where         | `helpdeskDeletion`                        | `helpdeskCounter.state`                         | **Outside this database**                    |
| Who keeps it  | The plugin                                | The plugin                                      | **The host.** The plugin does not provide it |
| What for      | Answering repeats, showing `completed`    | Refusing late writes for a deleted organization | Erasing again after restoring a backup       |
| Personal data | A pseudonym: the hash of the contact's id | An organization's id                            | The contact's id                             |
| How long      | 30 days, then the next sweep              | Permanently                                     | As long as the oldest backup, at least       |
| What if lost  | A repeat answers 404. Nothing comes back  | A late write could get in                       | Erased people come back and nobody knows     |

The second version of this ADR kept every record forever. That was wrong twice: a contact id can still be linked to a person through a log or
another system, and the reason given, restoring backups, does not hold.

| Record                                   | After completion it contains                                                                           | Kept                                          |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| Erased contact                           | `scopeKey`, `deletionKey` (hash), `status`, `attempts`, times. **No contact id, no user id, no error** | **30 days,** then the sweep removes it        |
| Purged organization                      | The same                                                                                               | **30 days,** the same way                     |
| Closed counter of a deleted organization | `scopeKey`, `organizationId`, the number 0, `closed`                                                   | **Permanently**                               |
| Unfinished deletion                      | Everything in the table above. Needed for the work                                                     | Until completed, never removed because of age |

- **Why keep it at all:** callers repeat requests, and must be able to see `completed`. 30 days cover a retry and the usual time for answering a request
  about erasure.
- **Why a hash and not a random id:** the record must be found by the contact id that a caller sends. A random id could be found only through a
  table that links the two, which would defeat it.
- **The hash is pseudonymous, not anonymous.** It is deterministic. Whoever has or guesses the contact id can test whether it was erased. If the database gives serial ids, all of
  them can be tried. The answer is only "this id was erased, at this time". That is why it is removed as well.
- **Why the counter of an organization stays:** a request that passed the organization check can write at any time later, and nothing else would
  stop it. There is no time after which that is ruled out. A new organization with [the same id](#which-organization-is-it) has a row of its own. It
  contains the id of an organization and nothing about its members or customers. An organization of one person can still be
  linked to that person. A host that has ruled out late writes can delete the row itself, except the one for the data of 0.0.3
  (`organization:<id>`): it also says that this data can no longer be adopted.
- **A contact needs no such row.** Every write locks the contact or a ticket. Both are gone, so a late write fails without any record.
- **The exact boundary:** the record is due 30 × 24 hours after `completedAt`. **What counts is the removal, not the hour:** until a sweep has removed it, a
  repeat still answers success; afterwards 404. Tested just before, just after without a sweep, and after the sweep. Without a sweep it stays.
- **Cleanup:** each sweep removes up to 1,000 records that are due. Unfinished ones are never touched.

| After the cleanup                                  | Behavior                                                                                              |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Erase the same contact again, or ask for its state | 404 `CONTACT_NOT_FOUND`, as for an id that never existed                                              |
| A write that is late                               | Refused, as before. Tested with a message to an erased contact and a ticket for a purged organization |
| Purge the same organization again                  | Works, verifies again, success                                                                        |
| An organization is created again with the same id  | Works, see [above](#which-organization-is-it)                                                         |

### Restoring a backup

**The records cannot say what to erase again.** They are in the same database and go back in time with it.

| The backup is from                 | After restoring                                        | What to do                                                                 |
| ---------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------- |
| Before the erasure                 | The person is back, visible, and no record knows of it | **The host erases again,** from a list that it keeps outside this database |
| During the erasure                 | Closed and invisible, as at that moment                | Nothing. The sweep finishes it, with an event                              |
| After it                           | Erased                                                 | Nothing                                                                    |
| Before an organization was deleted | The organization and its helpdesk are back             | Delete it again in Better Auth, then purge                                 |
| During a purge                     | The organization is gone, its rest closed              | Nothing. The sweep finishes it. If the id is in use again, the same        |
| Before the migration to 0.0.4      | Organizations have no tenant value                     | Migrate, register each one that exists, then as above                      |

### Runbook: a backup that is older than an erasure

**Before anything happens: keep the list.** In another database or system, with its own backup.

1. **Before** each erasure or purge, write down: organization id **and tenant value** (`getHelpdeskAddress`, before the organization is deleted), contact id, kind (`erase`, `anonymize` or `purge`), time.
2. Mark it as done on success, `completed` or `contact.deleted` (which names the `mode`). A job repeats what is not done.
3. **Write down merges too,** from `contact.merged`. A backup can be older than the merge. Then the two are separate contacts again, and erasing
   one leaves the other.
4. Keep entries for longer than the oldest copy you could restore: backups, snapshots, point-in-time recovery. The list names people, so it needs
   its own protection and an end.

**After restoring, before the application serves requests:**

1. **Keep everything out:** web traffic, incoming mail, jobs, the sweep. Only your own script for the steps below may connect.
2. If the backup is from before the migration, migrate, [repair the columns](#repair-of-such-columns) if that was necessary before, and [register](#registration) the organizations. Start only 0.0.4.
3. Take all entries that were made after the backup, and a safety margin before it. For each erased contact, add every contact that the list says was
   merged into it, **directly or through others: repeat until nothing is added.** If A was merged into B and B into X, erasing X means erasing X, B and A. Entries that name only A and B are easy to miss, and A would stay visible.
4. With an agent's session that has `contact:delete`, `contact:read` and `ticket:read`, call `deleteHelpdeskContact` for each, with the same mode:

   | Answer                                | What to do                                                                |
   | ------------------------------------- | ------------------------------------------------------------------------- |
   | Success                               | Done                                                                      |
   | `CONTACT_NOT_FOUND`                   | Not in this backup, or merged into another entry, or already erased. Done |
   | `DELETION_PENDING`                    | Ask again until it is a success                                           |
   | `TOO_MANY_DELETIONS` or another error | **Stop.** Solve it before letting anybody in                              |

5. Organizations: look for the id **in Better Auth first.** If it is there, ask `getHelpdeskAddress` and **compare the tenant value with your entry:**

   | In Better Auth | Tenant value                                                         | What to do                                                                                                                    |
   | -------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
   | Not there      |                                                                      | Purge, and expect `verified: true`. `false` each time, without an error: the backup has nothing of it, done                   |
   | There          | `SUBMISSION_NOT_ALLOWED`: it is not registered. Or both are `legacy` | Nothing here can tell which one it is. Somebody has to decide it from the host's records, for example by the date of creation |
   | There          | The same, and **not** `legacy`                                       | It is the one that was deleted. Delete it in Better Auth, then purge it, and expect `verified: true`                          |
   | There          | **Another**                                                          | **A later organization with the same id. Do not delete it.** Purge with `previous: true`                                      |

6. **If an organization was registered again after the restore,** its tenant value is a new one, unless it was adopted. Give its mailboxes and forms the [address](#mail-and-forms-that-were-under-way) again.

**What was tested:** steps 3 and 4 on SQLite, for one contact and for a chain of two merges. PostgreSQL and MySQL, organizations, and a backup taken during an erasure or a purge were not. That is
[required before the release](../0.0.4-IMPLEMENTATION-PLAN.md#not-tested-yet).

## Privacy while a deletion is unfinished

- **Message bodies are free text and can contain anything:** names, addresses, health data, passwords. Removing the contact's name does not
  make them anonymous. **Until `completed`, the person has not been erased.**
- **Not reachable through the plugin** from the start on, neither whole nor in part. That is a protection, not an erasure.
- **Still in the database,** for anybody with SQL access, and in backups made meanwhile.
- **How long:** measured 3 to 9 seconds of work for 10,000 tickets, 14 to 78 seconds for 50,000. What takes more than 20 seconds continues with
  the next sweeps, so it can take some minutes. After a crash, until the next sweep after the lease. If the database keeps failing, until somebody
  repairs it.
- **A host that must confirm an erasure** to somebody confirms it on `completed` or on `contact.deleted`, not when it sent the request.

## Finding and repairing incomplete deletions

- **`GET /helpdesk/contact/deletion`** with `contact:delete` and `contact:read`: state, attempts, `lastError`, times. For one contact.
- **`listHelpdeskDeletions`,** on the server only: the 100 oldest that are not completed, of all tenants. For [alerts](#what-to-monitor).
- **The log** gets an error each time the sweep fails to continue one.
- **Repair:** fix the cause that `lastError` names, then sweep or ask again. No row has to be edited.

## Lock order

Contact, ticket, counter, as before, with one addition: **the start touches tickets before contacts.** With Drizzle on MySQL, a reply
locks its ticket and then, through a foreign key, the contact. The prototype first did it the other way round, and a reply and an
erasure blocked each other in 25 of 25 runs. In the right order: 0 of 25.

## Custom repositories

**Without organizations,** a repository written for 0.0.3 starts and works. The new methods form one optional group, `deletions`, plus the optional
`contacts.listByUser`:

| Operation          | Without `deletions`                                                                  |
| ------------------ | ------------------------------------------------------------------------------------ |
| Erase              | One transaction as in 0.0.3. All or nothing, so a success is honest. Its limits stay |
| Tokens             | The check on each use works, with methods that 0.0.3 required                        |
| Status, resumption | Empty. There is nothing unfinished                                                   |

**With organizations, `deletions` and `counters.open` are required, and the plugin refuses to start without them. This breaks custom repositories written
for 0.0.3.** They store by a key that they build themselves, and cannot tell two organizations with one id apart. Running them would silently bring back
exactly what this decision removes. The startup check compares the host's repository with ours, method by method. The contract says what each has to
guarantee, also about other spellings, and our contract tests check it.

**Prisma on MySQL is refused with organizations.** It was never supported, because Prisma does not compare our condition with the current row. With organizations that would mean a
purge that reports success and a write that lands afterwards. Without organizations it still starts with a warning, as in 0.0.3.

### A purge that answers `verified: false`

With an adapter that has no transactions, the steps run, but nothing can be locked or proven: `{ success: false, verified: false }`. It is not a completed
deletion. The HTTP status is 200, because no error happened, so **callers must read `success`**, not only catch errors.

1. Make sure that the organization is deleted in Better Auth, and that all requests that began before have ended.
2. Purge again.
3. Count the rows whose `scopeKey` ends in `:<id>` in `helpdeskTicket`, `helpdeskConversation`, `helpdeskMessage`, `helpdeskAccessToken`,
   `helpdeskContact` and `helpdeskOutbox`. All must be 0. If not, start again at 1.
4. Record the result in the host's own list. **Only this count is the proof,** the plugin never gives one here.

The same answer for an id under which nothing is known means just that. Check the spelling.

## Limits

- **All processes must run 0.0.4.** 0.0.3 does not look for deletions. **No erasure and no purge may run while any process still runs 0.0.3,** see
  the [plan](../0.0.4-IMPLEMENTATION-PLAN.md#order).
- **Rolling back to 0.0.3 with an unfinished erasure** makes its remaining tickets visible to agents again. Check
  `listHelpdeskDeletions` first.
- **A mail that arrives again during the erasure** with the same key is refused, because its ticket still holds the key.
- **Erasing a contact does not block the address.** A mail that is being filed at that moment, or arrives later, creates a **new** contact with
  the same address, as in 0.0.3. Nothing is added to the erased one. A host that must refuse further mail does so in `beforeTicketCreate`.
- **An organization without a tenant value is refused** until it is registered. After the upgrade that is every one.
- **0.0.3 must not run any more when the first organization is registered or purged.** It files under the old key, where 0.0.4 does not show it. A purge with
  `previous` takes that for an earlier organization's and deletes it, and 0.0.3 can still write after a successful purge.
- **Do not restore an organization while it is being purged.** If its row returns with its tenant value between the purge's check and its lock, its data is deleted.
- **An operation that is under way when somebody loses access can still end (D16).** A change of a ticket checks again, when it writes, that the ticket has the same agent and team. It does not check the author again. Whoever saw it through a team or as an admin,
  and loses the account or the membership at that moment, can finish this one request. Deleting an account does not end every request at once. **What it leaves:**
  - Account deleted: no change can assign a ticket to them any more, and their next request is refused. A ticket that they were **filing** can be stored as assigned to them, except on PostgreSQL, where its foreign key refuses it. It looks taken. M1 closes this.
  - Removed from the organization: an assignment to them can stay on the ticket. They cannot read it, but it looks taken.
  - **Removed from the team only: if that request assigned the ticket to them, they keep it,** and read what is written in it later, until somebody assigns it again. That is no more than an assignment a second earlier would have given: **being assigned outlasts the
    team, always.** Whoever takes somebody out of a team for safety must look for the tickets that are assigned to them, **after** the removal.
- **SQL that changes a ticket must raise its `version`,** or `expectedVersion` does not notice it. Who may see the ticket is checked independently of that (D16), except for agents who may see all tickets: for them, only the version tells of a change. See
  [HD-16](../audits/0.0.4-audit.md#hd-16).
- **`adopt: false` that arrives late** can register the next organization as new, which can then not adopt any more. Nothing is lost, but its old data stays out of reach.
- **Several registrations of one organization at once:** all but one can get `ORGANIZATION_REQUIRED`. Ask again.
- **A refused purge** has deleted nothing of the one that exists. What earlier ones left may already be gone, if it was created during the purge.
- **A purge names an id, not one of its generations.** It never touches one that lives. If several have been deleted and not purged yet, one purge deletes the data of all of them,
  also if it was asked for because of the first.
- **At 1,000 tenant values under one id,** a purge refuses with `DELETION_PENDING`, because it could miss some.
- **Without a purge, late writes for an earlier organization can still succeed,** into its own old data, which nobody can read any more. A purge
  deletes them.
- **Tickets that 0.0.2 filed under merged contacts** move in the start transaction, however many they are.

## Rejected

| Alternative                                              | Why not                                                                                          |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| "Call it again" without a record (first proposal)        | Nobody knows that something is left, and new messages get in                                     |
| Longer time limits only                                  | Helps Prisma. MySQL holds its locks just as long                                                 |
| Keeping completed records forever (second version)       | Linkable to a person, and no help after restoring a backup                                       |
| Opening a closed organization when a new one appears     | Would also let in late writes for the old one                                                    |
| Comparing creation dates (third and fourth version)      | Equal dates and clocks of different hosts cannot be told apart. A late purge deleted the new one |
| An id of our own in a table of ours, by organization id  | It would be found by the id that is used again, so the first request decides, by guessing        |
| Giving an organization its value at the first request    | The same guess. A late request for the old one would name the new one                            |
| Looking once more before an event is published           | The organization can be replaced after the last look                                             |
| Mail with an optional tenant value (first idea for D13)  | Hosts that leave it out would go on giving late mail to the wrong organization, silently         |
| Documenting mixed spellings without refusing them        | The damage, a contact of somebody else made anonymous, cannot be undone                          |
| Better Auth's hooks `afterCreateOrganization` and so on  | They run after the organization exists. A crash in between leaves one without a value            |
| Removing the closed marker after some time               | A write can be later than any time we choose                                                     |
| Removing the record at completion                        | A caller who repeats cannot tell "done" from "never existed"                                     |
| Marking each ticket as "being erased", all at once       | Works, but took 4.1 s for 50,000 tickets on MySQL, during which others waited 3.9 s              |
| Marking them in portions                                 | **Let new data in:** 33 (PostgreSQL) and 66 (MySQL) writes begun after the start were accepted   |
| Checking the organization after each commit (first plan) | If the process dies in between, the data stays and nobody knows                                  |
| Locking Better Auth's organization row                   | Writes to a table that is not ours                                                               |
| Waiting some seconds before the purge                    | A hope, not a guarantee                                                                          |
| Locking the contact for every message                    | Messages of one contact would wait for each other                                                |
| A job queue                                              | A dependency or a service, for something the sweep can do                                        |
