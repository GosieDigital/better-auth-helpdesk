---
"@gosiedigital/better-auth-helpdesk": patch
---

Deleting and merging contacts, and deleting users, holds up others far less.

**This needs a migration: nine new indexes, and nothing else.** Run `npx auth@latest migrate`, or `generate` and your ORM's
migration. Without them everything still works, but deleting is slow. `docs/UPGRADING.md` has the order, what to do with
large tables, and what to do if the migration is interrupted.

- **On MySQL,** erasing a contact or deleting a user made visitors wait who had nothing to do with it, for up to 50 seconds,
  and then failed their request. The plugin now looks for the rows first and names them by their id. In tables with only a few
  hundred rows, others can still wait for a moment. **Erasing thousands of tickets with random ids can still make a whole
  helpdesk wait on MySQL, unless it runs with `READ COMMITTED`,** and with random ids an erasure takes about twice as long as before. **On PostgreSQL,** erasing a contact with thousands of tickets now ends.
- **An agent whose account is deleted while they write gets the right answer.** If their ticket or message was stored, it is a
  success with `assigneeId: null` and `authorUserId: null`. Until now a ticket was stored and the answer was
  `INVALID_ASSIGNEE`. Assigning an existing ticket is unchanged. If nothing was stored, the answer is
  `HELPDESK_UNAUTHORIZED`.
- **A message no longer keeps the id of an author** who was deleted at that moment. If a process dies at the wrong moment, an id
  can still stay where the database has no foreign keys, as on MySQL with Better Auth's migration.
  `docs/DATABASE-DESIGN.md` shows how to find and remove it.
- **A repeated request** with an idempotency key is refused with `HELPDESK_UNAUTHORIZED` if the account is gone by then.

**Filing without pause for a contact does not keep it from being erased.** Tickets that come in after the
plugin has looked are deleted last. On MySQL, others may have to wait for a moment then.

**Custom repositories** keep working. New and optional: `contacts.hold` and `tickets.idsByContact`, with a third
argument for `contacts.erase`. If the plugin finds a ticket after your `erase`, it rolls the deletion back and answers `CONTACT_CONFLICT`. `forgetUser` is no longer called inside of a transaction.

**Only deadlocks are repeated.** An error whose message happened to contain the code of one, such as an id 40001, was repeated, too.

**Stop every process with 0.0.2 before you merge or delete contacts,** as before: it still files tickets for a contact that is
gone. `docs/UPGRADING.md` says how to replace old processes.
