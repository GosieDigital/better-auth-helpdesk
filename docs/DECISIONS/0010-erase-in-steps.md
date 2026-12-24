# 10. Erasing and purging happen in recorded steps

**Erasing a contact: approved in principle on 2026-12-23. Purging an organization: redesigned after that approval, and not approved yet.** Nothing
is implemented. Decided as well: migration before deployment, the answers for unverified purges and repeats, 30 days for records, and that a purge
refuses an organization that exists, see the [plan](../0.0.4-IMPLEMENTATION-PLAN.md#decision-log).

All results come from a throwaway prototype, see the audit's rounds
[two](../audits/0.0.4-audit.md#second-round-evidence-for-the-revised-design),
[three](../audits/0.0.4-audit.md#third-round-recovery-retention-sweep-and-size),
[four](../audits/0.0.4-audit.md#fourth-round-reused-ids-and-killed-migrations) and
[five](../audits/0.0.4-audit.md#fifth-round-generations-of-an-organization). The fifth replaced the comparison of creation dates by a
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

**Decision: each organization gets a random value of its own, the tenant value, and it is part of every key we store.**

- **Better Auth writes it itself,** in the same `INSERT` as the organization, through its documented `additionalFields`:

  ```ts
  organization({ schema: { organization: { additionalFields: helpdeskOrganizationFields } } })
  ```

  The field has a random default and is `input: false` and `returned: false`: clients can neither set nor see it. The plugin refuses to start in
  organization mode without exactly this object.
- **The key of all our rows** is `organization#<tenant value>:<organization id>`. Whatever belongs to an earlier organization has another key. It cannot
  be found by a request for the later one, and a late write for the earlier one cannot land in the later one.
- **No clock takes part.** Skew of any size and in both directions changes nothing.

| Situation                                                          | Behavior                                                                                                    |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Id used again, with or without a purge before                      | The new one starts empty, at ticket number 1, at once                                                       |
| Same id **and** same creation date                                 | The same                                                                                                    |
| A request that began for the old one ends after the new one exists | Its write goes to the old key or is refused. Never into the new one                                         |
| A request that names only the id begins after the new one exists   | It means the new one, whoever it was sent for. See [Limits](#limits) (D13)                                  |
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
- **`adopt: true` is not verified.** If the first organization is deleted in the very moment of its adoption, or before the call arrives, and the host then adopts for the
  next one, the next one gets the old data. The plugin has nothing that could show it.
- **Register directly after the upgrade, not later from a job.** It is the host's word for the organization that has the id **now**. If the id changed hands in
  between, the call gives the old data to the wrong one.
- **Calling it again is safe,** and changes nothing for an organization that works. It answers `registered: true` if the organization has what was asked for.
- **An organization that was purged and then restored** gets a new tenant value with `adopt: false`. Its old gate stays closed, and nothing comes back.
- **One that has a tenant value of its own can never adopt.** The value proves that the old data is not its own.
- **`ORGANIZATION_REQUIRED` means that the organization changed during the call,** or that the read came from a replica that lags. Ask again.
- **What the plugin cannot repair:** if an id was used again **before** the upgrade, 0.0.3 has already mixed the data of both. Nothing in the
  database says which row belongs to which. `adopt: true` then takes all of it.

### Spellings of an id

MySQL compares text without regard to case and trailing spaces, so it finds an organization under another spelling. We therefore use the id that the
database returned, never the one that was sent, and compare the tenant value, not the key, to decide whether an organization is alive. **A purge
touches only what is stored under exactly the id it was given.** Another spelling answers `success: false`. Otherwise, on a host whose `organization.id` is case-sensitive and
whose other columns are not, purging `ACME` would have deleted the living `acme`.

**Two ids that differ only in case, and data from 0.0.3,** on a database that takes them for the same: 0.0.3 already treated the two as one, and their old data is mixed. The plugin
refuses with `ORGANIZATION_EXISTS` whatever would open or delete something that is stored under the other spelling. So a purge deletes nothing of an organization that exists, also if it is not registered yet, but:

- The one whose spelling the common counter does not have cannot adopt. It can register as new.
- A purge stays refused while rows of both spellings are there. It has closed the common counter by then. Its record stays open without naming a reason, and each sweep tries it again.
- Whoever adopts also sees the old rows of the other, as with 0.0.3. **Erasing such a contact makes it anonymous before it is refused, for good.** Do not adopt with mixed data.
- The same answers come if the host changes the spelling of an id with SQL.

**This setup is not supported, proposed as D14.** To repair it with SQL, stop the sweep, correct the counter's `scopeKey` to `organization:<id>`, and adopt. If a purge was tried before, also
set the counter's `state` to `NULL` and delete the unfinished `helpdeskDeletion` record of the other spelling. Adopting takes over all old rows that are left, also those of the other one. Registering as
new needs no repair, and leaves the old rows stored and out of reach.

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
- **Realtime:** channels are named after the id, so an event of an earlier organization is not published. It is checked before the hook and again right before publishing,
  two more reads for each event. An organization that is replaced within that last moment can still be missed. A host that puts `scope.tenant` into the channel's name closes that too.
  While an organization is not registered, its events wait and are tried again.
- **Outbox handlers and hooks** still get events of an earlier one, with its `scope.tenant`. A host that keys anything by the organization id alone must look at it.
- **Better Auth's `member` rows** are not ours. If an organization is deleted with SQL and its members are left, they are members of the next one
  with this id, in Better Auth and here. Delete organizations through Better Auth.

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
| Before the migration to 0.0.4      | Organizations have no tenant value                     | Migrate, register each one that exists, then as above                      |

### Runbook: a backup that is older than an erasure

**Before anything happens: keep the list.** In another database or system, with its own backup.

1. **Before** each erasure or purge, write down: tenant, contact id or organization id, kind (`erase`, `anonymize` or `purge`), time.
2. Mark it as done on success, `completed` or `contact.deleted` (which names the `mode`). A job repeats what is not done.
3. **Write down merges too,** from `contact.merged`. A backup can be older than the merge. Then the two are separate contacts again, and erasing
   one leaves the other.
4. Keep entries for longer than the oldest copy you could restore: backups, snapshots, point-in-time recovery. The list names people, so it needs
   its own protection and an end.

**After restoring, before the application serves requests:**

1. **Keep everything out:** web traffic, incoming mail, jobs, the sweep. Only the script of step 4 may connect.
2. If the backup is from before the migration, migrate and [register](#registration) the organizations. Start only 0.0.4.
3. Take all entries that were made after the backup, and a safety margin before it. For each erased contact, add every contact that the list says was
   merged into it.
4. With an agent's session that has `contact:delete`, `contact:read` and `ticket:read`, call `deleteHelpdeskContact` for each, with the same mode:

   | Answer                                | What to do                                                                |
   | ------------------------------------- | ------------------------------------------------------------------------- |
   | Success                               | Done                                                                      |
   | `CONTACT_NOT_FOUND`                   | Not in this backup, or merged into another entry, or already erased. Done |
   | `DELETION_PENDING`                    | Ask again until it is a success                                           |
   | `TOO_MANY_DELETIONS` or another error | **Stop.** Solve it before letting anybody in                              |

5. Organizations: if it exists again, delete it in Better Auth. Then purge it, and expect `verified: true`.
6. Check: `listHelpdeskDeletions` is empty, and each id of the list is gone.
7. Only then start the sweep, jobs and traffic. Events that were waiting in the backup are delivered again.

**Do this once, and before new data arrives.** With serial ids, a restored database gives the same ids to new contacts. Repeating an old list later
would erase the wrong person.

**What was tested:** steps 3 and 4 for one contact, on SQLite. PostgreSQL and MySQL, merges and organizations were not. That is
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
- **A request that names only an id means whoever has it now.** A mail for the earlier organization that arrives, or is delivered again, after the id was used again becomes a ticket of the next one.
  No stored data is shown or deleted, but the message reaches the wrong agents. The plugin cannot see whom it was meant for. **Open decision (D13):** an optional `tenant` for inbound mail, refused if it is another.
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
