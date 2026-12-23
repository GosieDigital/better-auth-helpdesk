# 10. Erasing and purging happen in recorded steps

**Approved in principle on 2026-12-23. Not implemented, and implementation is not authorized yet.** Decided as well: migration before deployment, the
answers for unverified purges and repeats, and 30 days for records, see the [plan](../0.0.4-IMPLEMENTATION-PLAN.md#decision-log). This version replaces the first proposal, which relied on calling the
endpoint again. All results below come from a throwaway prototype, see the audit's
[second](../audits/0.0.4-audit.md#second-round-evidence-for-the-revised-design) and
[third](../audits/0.0.4-audit.md#third-round-recovery-retention-sweep-and-size) and
[fourth round](../audits/0.0.4-audit.md#fourth-round-reused-ids-and-killed-migrations). The third round changed how long records are kept and
what they contain, how much a sweep does, and what is refused when too much is unfinished.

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

Indexes: (`status`, `availableAt`) for the sweep, (`scopeKey`, `status`) for lists. One more column, `helpdeskCounter.closedAt`, closes
an organization. The migration is described in the [plan](../0.0.4-IMPLEMENTATION-PLAN.md#migration).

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

## Purging an organization

Better Auth deletes the organization, and we cannot make its transaction include ours or lock its rows from a plugin. So the purge has
its own gate and does not depend on when the organization disappeared.

1. **Close the gate.** The tenant's row in `helpdeskCounter` gets `closedAt`, and the deletion is recorded, in one transaction.
2. **Every write that can bring the first data of a tenant takes the gate:** creating a contact, taking a ticket number, and the event of
   an export. It locks the counter's row in the transaction that writes, and gets in only if `closedAt` is empty, or for a
   [newer organization with the same id](#an-organization-id-is-used-again). All other writes need an existing contact or ticket.
3. **Steps** as above, for tickets, orphaned rows, records of erased contacts, and events, then contacts. A contact is locked,
   its tickets are looked for once more, then it is deleted.
4. **Finish:** lock the gate, verify, set `completed`.

Afterwards, a deleted organization stays closed. One that still exists, and is not newer than the purge, is opened again: purging it remains a reset, and its ticket
numbers start at 1. Whether it exists is asked once at the end. An error there is a failed attempt, not a "no".

**A write that passed the organization check long ago** meets the closed gate, or finds its contact gone. Both undo it. There is no
window between a commit and a later check, because there is no later check.

### An organization id is used again

Better Auth gives random ids by default, but a host can set them itself. A closed gate must not lock out a new, legitimate organization, and the new
one must not receive what was meant for the old.

**The rule:** a request brings along when the organization, or for an agent the membership, was created. It reads both anyway to check access. A closed
gate lets it in only if that is **after** `closedAt`, and if no purge of this id is unfinished. The marker stays where it is.

| Situation                                                           | Behavior                                                                                                               |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| New organization, created after the purge began and it is completed | Works at once, without any step by the host. Tickets start at number 1                                                 |
| A write for the **old** one that comes even later                   | Refused. It carries the old creation date                                                                              |
| New one, but the purge of the old is unfinished                     | `SUBMISSION_NOT_ALLOWED` until the sweep has finished it. Otherwise the purge would delete its data                    |
| The old one is put back with its old creation date                  | `SUBMISSION_NOT_ALLOWED`. It cannot be told from a late write. One purge opens it                                      |
| New one, but the old was **never purged**                           | **It sees the old tickets,** as in 0.0.3. Nothing tells the plugin. **Purge before using an id again**                 |
| The purge is called again when the new one exists                   | **Deletes the new one's data.** Purging an existing organization is a reset. Jobs must not repeat an old purge blindly |

- **Clocks:** both times come from the hosts' processes. If the one that creates the organization is behind the one that purged, a new organization
  created within that difference stays closed. It fails closed, and a purge opens it.
- Tested on SQLite, PostgreSQL and MySQL: every row except the last but one, which is how 0.0.3 behaves, and the difference between clocks.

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
| The counter of a deleted organization   | Permanent: its id, the number 0 and a date. See [Retention](#retention-of-records)                |
| Text that **others** wrote elsewhere    | If an agent quotes the person in another customer's ticket, nothing connects it to the contact    |
| Backups, logs, replicas, search indexes | Outside the plugin. The host's responsibility                                                     |

## Retention of records

Three records are easily confused:

|               | Completed deletion of a contact           | Closed organization (tombstone)                 | The host's own list of erasures              |
| ------------- | ----------------------------------------- | ----------------------------------------------- | -------------------------------------------- |
| Where         | `helpdeskDeletion`                        | `helpdeskCounter.closedAt`                      | **Outside this database**                    |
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
| Closed counter of a deleted organization | `scopeKey`, the number 0, `closedAt`                                                                   | **Permanently**                               |
| Unfinished deletion                      | Everything in the table above. Needed for the work                                                     | Until completed, never removed because of age |

- **Why keep it at all:** callers repeat requests, and must be able to see `completed`. 30 days cover a retry and the usual time for answering a request
  about erasure.
- **Why a hash and not a random id:** the record must be found by the contact id that a caller sends. A random id could be found only through a
  table that links the two, which would defeat it.
- **The hash is pseudonymous, not anonymous.** It is deterministic. Whoever has or guesses the contact id can test whether it was erased. If the database gives serial ids, all of
  them can be tried. The answer is only "this id was erased, at this time". That is why it is removed as well.
- **Why the counter of an organization stays:** a request that passed the organization check can write at any time later, and nothing else would
  stop it. There is no time after which that is ruled out. It does not lock out a new organization with
  [the same id](#an-organization-id-is-used-again). It contains the id of an organization and nothing about its members or customers. An organization of one person can still be
  linked to that person. A host that has ruled out late writes can delete the row itself.
- **A contact needs no such row.** Every write locks the contact or a ticket. Both are gone, so a late write fails without any record.
- **The exact boundary:** the record is due 30 × 24 hours after `completedAt`. **What counts is the removal, not the hour:** until a sweep has removed it, a
  repeat still answers success; afterwards 404. Tested just before, just after without a sweep, and after the sweep. Without a sweep it stays.
- **Cleanup:** each sweep removes up to 1,000 records that are due. Unfinished ones are never touched.

| After the cleanup                                  | Behavior                                                                                              |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Erase the same contact again, or ask for its state | 404 `CONTACT_NOT_FOUND`, as for an id that never existed                                              |
| A write that is late                               | Refused, as before. Tested with a message to an erased contact and a ticket for a purged organization |
| Purge the same organization again                  | Works, verifies again, success                                                                        |
| An organization is created again with the same id  | Works, see [above](#an-organization-id-is-used-again)                                                 |

### Restoring a backup

**The records cannot say what to erase again.** They are in the same database and go back in time with it.

| The backup is from                 | After restoring                                        | What to do                                                                 |
| ---------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------- |
| Before the erasure                 | The person is back, visible, and no record knows of it | **The host erases again,** from a list that it keeps outside this database |
| During the erasure                 | Closed and invisible, as at that moment                | Nothing. The sweep finishes it, with an event                              |
| After it                           | Erased                                                 | Nothing                                                                    |
| Before an organization was deleted | The organization and its helpdesk are back             | Delete it again in Better Auth, then purge                                 |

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
2. If the backup is from before the migration, migrate. Start only 0.0.4.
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

- **`GET /helpdesk/contact/deletion`** with `contact:delete`: state, attempts, `lastError`, times. For one contact.
- **`listHelpdeskDeletions`,** on the server only: the 100 oldest that are not completed, of all tenants. For [alerts](#what-to-monitor).
- **The log** gets an error each time the sweep fails to continue one.
- **Repair:** fix the cause that `lastError` names, then sweep or ask again. No row has to be edited.

## Lock order

Contact, ticket, counter, as before, with one addition: **the start touches tickets before contacts.** With Drizzle on MySQL, a reply
locks its ticket and then, through a foreign key, the contact. The prototype first did it the other way round, and a reply and an
erasure blocked each other in 25 of 25 runs. In the right order: 0 of 25.

## Custom repositories

The new methods form one optional group, `deletions`, plus the optional `contacts.listByUser`. A repository written for 0.0.3 starts and
works without them:

| Operation          | Without `deletions`                                                                          |
| ------------------ | -------------------------------------------------------------------------------------------- |
| Erase              | One transaction as in 0.0.3. All or nothing, so a success is honest. Its limits stay         |
| Purge              | Runs as in 0.0.3, but answers `success: false, verified: false`. We cannot know what is left |
| Tokens             | The check on each use works, with methods that 0.0.3 required                                |
| Status, resumption | Empty. There is nothing unfinished                                                           |

The same holds for purging with an adapter that has no transactions. Erasing already refuses there.

### A purge that answers `verified: false`

`{ success: false, verified: false }` means: **the delete statements ran, and nobody knows whether something is left.** It is not a completed
deletion. The HTTP status is 200, because no error happened, so **callers must read `success`**, not only catch errors.

| Question                       | Answer                                                                                                                                        |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Was something deleted?         | Yes, normally everything that existed at that moment. Only a write at the same time or afterwards can be left                                 |
| And if it throws instead?      | With transactions: nothing was deleted. Without: a part may be gone, and the rest is still there                                              |
| Is there a record, or a retry? | **No.** It is not in `listHelpdeskDeletions`, and no sweep continues it. The organization is not closed                                       |
| Is a retry safe?               | Yes, it deletes what is left. But only if no new organization has [the same id](#an-organization-id-is-used-again). It answers the same again |
| What must the operator do?     | Below                                                                                                                                         |

1. Make sure that the organization is deleted in Better Auth, and that all requests that began before have ended.
2. Purge again.
3. Count the rows with `scopeKey = 'organization:<id>'` in `helpdeskTicket`, `helpdeskConversation`, `helpdeskMessage`, `helpdeskAccessToken`,
   `helpdeskContact` and `helpdeskOutbox`, or in the custom store. All must be 0. If not, start again at 1.
4. Record the result in the host's own list. **Only this count is the proof,** the plugin never gives one here.

A repository that implements `deletions` gets the verified purge.

## Limits

- **All processes must run 0.0.4.** 0.0.3 does not look for deletions. **No erasure and no purge may run while any process still runs 0.0.3,** see
  the [plan](../0.0.4-IMPLEMENTATION-PLAN.md#order).
- **Rolling back to 0.0.3 with an unfinished erasure** makes its remaining tickets visible to agents again. Check
  `listHelpdeskDeletions` first.
- **A mail that arrives again during the erasure** with the same key is refused, because its ticket still holds the key.
- **Erasing a contact does not block the address.** A mail that is being filed at that moment, or arrives later, creates a **new** contact with
  the same address, as in 0.0.3. Nothing is added to the erased one. A host that must refuse further mail does so in `beforeTicketCreate`.
- **While an existing organization is purged,** its new tickets are refused with `SUBMISSION_NOT_ALLOWED`.
- **Tickets that 0.0.2 filed under merged contacts** move in the start transaction, however many they are.

## Rejected

| Alternative                                              | Why not                                                                                        |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| "Call it again" without a record (first proposal)        | Nobody knows that something is left, and new messages get in                                   |
| Longer time limits only                                  | Helps Prisma. MySQL holds its locks just as long                                               |
| Keeping completed records forever (second version)       | Linkable to a person, and no help after restoring a backup                                     |
| Opening a closed organization when a new one appears     | Would also let in late writes for the old one                                                  |
| Removing the closed marker after some time               | A write can be later than any time we choose                                                   |
| Removing the record at completion                        | A caller who repeats cannot tell "done" from "never existed"                                   |
| Marking each ticket as "being erased", all at once       | Works, but took 4.1 s for 50,000 tickets on MySQL, during which others waited 3.9 s            |
| Marking them in portions                                 | **Let new data in:** 33 (PostgreSQL) and 66 (MySQL) writes begun after the start were accepted |
| Checking the organization after each commit (first plan) | If the process dies in between, the data stays and nobody knows                                |
| Locking Better Auth's organization row                   | Writes to a table that is not ours                                                             |
| Waiting some seconds before the purge                    | A hope, not a guarantee                                                                        |
| Locking the contact for every message                    | Messages of one contact would wait for each other                                              |
| A job queue                                              | A dependency or a service, for something the sweep can do                                      |
