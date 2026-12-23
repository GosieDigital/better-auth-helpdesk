# 10. Erasing and purging happen in recorded steps

**Proposed for 0.0.4. Not approved and not implemented.** This version replaces the first proposal, which relied on calling the
endpoint again. All results below come from a throwaway prototype, see
[the second round of the audit](../audits/0.0.4-audit.md#second-round-evidence-for-the-revised-design).

## Problem

0.0.3 erases a contact in one transaction. Prisma's default limit of 5 seconds ends that for 10,000 tickets, and MySQL makes others
wait ([HD-05](../audits/0.0.4-audit.md#hd-05)). A purge fails or leaves data when somebody writes at the same time
([HD-01](../audits/0.0.4-audit.md#hd-01)). Splitting the work is only acceptable if a half-finished deletion is recorded, invisible,
closed to new data, and finished without anybody remembering it.

## Decision

A deletion is a row in a new table, `helpdeskDeletion`. It exists from the moment the deletion is accepted, and the same transaction
closes the contact or the organization.

### States

| State         | Meaning                                                 | Leaves it by                                    |
| ------------- | ------------------------------------------------------- | ----------------------------------------------- |
| `pending`     | Recorded and closed. Nobody is working on it            | A claim                                         |
| `in_progress` | Claimed until `availableAt` (60 seconds, renewed often) | The end, an error, or the lease running out     |
| `failed`      | The last attempt ended in an error. `lastError` says it | A claim, once `availableAt` has passed          |
| `completed`   | Verified: nothing is left                               | Never for a contact. A new purge starts it over |

`failed` is not final. The sweep tries again after 10 seconds, then 20, up to one hour, without a last attempt: giving up would
mean keeping data that somebody asked to have erased.

### Table

| Column                     | Content                                                                                   |
| -------------------------- | ----------------------------------------------------------------------------------------- |
| `scopeKey`                 | The tenant                                                                                |
| `deletionKey`, unique      | `<scopeKey>#<contactId>`, or `<scopeKey>#` for the organization                           |
| `contactId`                | Empty for an organization. No foreign key: the row outlives the contact                   |
| `actorId`                  | Who asked. Needed for the event if somebody else finishes the work. Emptied at completion |
| `status`, `attempts`       | See above. `attempts` is also the fence against a worker that lost its lease              |
| `availableAt`              | End of the lease, or time of the next attempt                                             |
| `lastError`                | The error's code or name, at most 64 characters. Never its message, which may quote data  |
| `createdAt`, `completedAt` | Times                                                                                     |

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
5. **Finish,** one transaction: check the claim, [verify](#what-completed-means), set `completed`, delete the contact, write the event.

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
- **Asking again after completion is a success,** because the record still exists. 0.0.3 answered 404. This is a visible change.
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
   an export. It locks the counter's row and requires `closedAt` to be empty, in the transaction that writes. All other writes need
   an existing contact or ticket.
3. **Steps** as above, for tickets, orphaned rows, records of erased contacts, and events, then contacts. A contact is locked,
   its tickets are looked for once more, then it is deleted.
4. **Finish:** lock the gate, verify, set `completed`.

Afterwards, a deleted organization stays closed. One that still exists is opened again: purging it remains a reset, and its ticket
numbers start at 1. Whether it exists is asked once at the end. An error there is a failed attempt, not a "no".

**A write that passed the organization check long ago** meets the closed gate, or finds its contact gone. Both undo it. There is no
window between a commit and a later check, because there is no later check.

### If the process dies

| Moment                    | State afterwards                        | Who continues                  |
| ------------------------- | --------------------------------------- | ------------------------------ |
| Before the start commits  | Nothing happened                        | The caller got no answer       |
| After the start           | `pending`, closed, invisible            | The next sweep                 |
| Between or during steps   | `in_progress`. The open step rolls back | The next sweep after the lease |
| Before the finish commits | `in_progress`, no event                 | The next sweep after the lease |
| After the finish          | `completed`, event stored               | The outbox delivers the event  |

**The sweep is `sweepHelpdeskOutbox`,** which hosts already have to run regularly. It takes up to 10 deletions with up to 100 steps each. A
host that never runs it has no recovery, except that the caller repeats the request. That is a requirement we must document
prominently, not a detail.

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

| Remains                                 | Why it may                                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| The deletion's record                   | Random ids and times. Answers repeats, and tells which contacts to erase again after restoring a backup |
| Events of the contact, until delivered  | Contain ids only, by rule. A purge deletes them too                                                     |
| The counter of a deleted organization   | Its id, the number 0 and a date. Without it, a late write would get in                                  |
| The organization's own deletion record  | The same                                                                                                |
| Text that **others** wrote elsewhere    | If an agent quotes the person in another customer's ticket, nothing connects it to the contact          |
| Backups, logs, replicas, search indexes | Outside the plugin. The host's responsibility                                                           |

## Privacy while a deletion is unfinished

- **Message bodies are free text and can contain anything:** names, addresses, health data, passwords. Removing the contact's name does not
  make them anonymous. **Until `completed`, the person has not been erased.**
- **Not reachable through the plugin** from the start on, neither whole nor in part. That is a protection, not an erasure.
- **Still in the database,** for anybody with SQL access, and in backups made meanwhile.
- **How long:** measured 3 to 9 seconds for 10,000 tickets, 16 to 78 seconds for 50,000. After a crash, until the next sweep after the
  lease. If the database keeps failing, until somebody repairs it.
- **A host that must confirm an erasure** to somebody confirms it on `completed` or on `contact.deleted`, not when it sent the request.

## Finding and repairing incomplete deletions

- **`GET /helpdesk/contact/deletion`** with `contact:delete`: state, attempts, `lastError`, times. For one contact.
- **`listHelpdeskDeletions`,** on the server only: all that are not completed, oldest first, for all tenants. Alert if one is older than an hour.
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

## Limits

- **All processes must run 0.0.4.** 0.0.3 does not look for deletions. Do not erase or purge during a rolling deployment.
- **Rolling back to 0.0.3 with an unfinished erasure** makes its remaining tickets visible to agents again. Check
  `listHelpdeskDeletions` first.
- **A mail that arrives again during the erasure** with the same key is refused, because its ticket still holds the key.
- **While an existing organization is purged,** its new tickets are refused with `SUBMISSION_NOT_ALLOWED`.
- **Tickets that 0.0.2 filed under merged contacts** move in the start transaction, however many they are.

## Rejected

| Alternative                                              | Why not                                                                                        |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| "Call it again" without a record (first proposal)        | Nobody knows that something is left, and new messages get in                                   |
| Longer time limits only                                  | Helps Prisma. MySQL holds its locks just as long                                               |
| Marking each ticket as "being erased", all at once       | Works, but took 4.1 s for 50,000 tickets on MySQL, during which others waited 3.9 s            |
| Marking them in portions                                 | **Let new data in:** 33 (PostgreSQL) and 66 (MySQL) writes begun after the start were accepted |
| Checking the organization after each commit (first plan) | If the process dies in between, the data stays and nobody knows                                |
| Locking Better Auth's organization row                   | Writes to a table that is not ours                                                             |
| Waiting some seconds before the purge                    | A hope, not a guarantee                                                                        |
| Locking the contact for every message                    | Messages of one contact would wait for each other                                              |
| A job queue                                              | A dependency or a service, for something the sweep can do                                      |
