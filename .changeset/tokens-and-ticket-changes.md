---
"@gosiedigital/better-auth-helpdesk": patch
---

Access tokens end with the address they were issued for, and a ticket is only changed by somebody who may still see it.

**Tokens.** Until now, a token kept opening its ticket after the user had changed the address it was sent to.

- The account's current address is compared each time a token is used, and again before a message is written, after your
  `beforeMessageSend` hook. That also works if you change the address by SQL.
- When Better Auth changes an address, the user's contacts in every organization get it, and their tokens are deleted.
- **When an account is deleted, its tokens end too,** and `issueHelpdeskAccessToken` answers `CONTACT_NOT_FOUND` for its
  contact. Nobody can tell any more whether the account had left the address. Tokens of visitors stay.
- **After the update,** tokens of accounts that have changed their address and filed no ticket since stop working.
- **Revoke the tokens of all accounts once,** after the last process that runs 0.0.3 or older has stopped. If somebody
  changed their address under one of these and then filed a ticket, a token that was sent to the old address still works,
  and nothing in the database shows which ones these are. So the statement deletes **every** token of a contact that belongs to an account,
  **also those that are valid and in use:**

  ```sql
  -- SQLite and MySQL
  DELETE FROM helpdeskAccessToken
  WHERE contactId IN (SELECT id FROM helpdeskContact WHERE userId IS NOT NULL);

  -- PostgreSQL
  DELETE FROM "helpdeskAccessToken"
  WHERE "contactId" IN (SELECT "id" FROM "helpdeskContact" WHERE "userId" IS NOT NULL);
  ```

  - These are the names that Better Auth's own migration and Prisma use. A schema that `auth generate` wrote for Drizzle has
    `helpdesk_access_token`, `helpdesk_contact`, `contact_id` and `user_id`. Use your own if you have changed them.
  - **Issue new tokens** to people with an account who still need one. Whoever signs in sees their tickets without a token.
  - Tokens of visitors, who have no account, are not affected.
  - Do this once. If a process with 0.0.3 or older still runs, it can leave such tokens behind again. This version does not,
    except in one rare case without transactions, see `docs/SECURITY.md`.
- **When you send a token, issue it first and read the contact's address after that.** Issuing takes over the account's current
  address. An address you read before may be the old one.

**Tickets.** `updateHelpdeskTicket` and `assignHelpdeskTicket` answer `TICKET_CONFLICT` if the ticket went to another agent
or team while the request was under way, also if that was done by SQL or by deleting the agent in Better Auth. Agents with
`ticket:read` may change every ticket, so for them only a raised `version` counts, as before. A ticket that a restricted
agent files while their account is deleted is no longer left assigned to them.

`docs/SECURITY.md` says what a request that is under way can still do.

**Custom repositories** keep working. They can add the new, optional `contacts.listByUser`.

This change needs no migration.
