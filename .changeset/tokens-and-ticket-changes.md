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
- **Delete the older tokens of accounts once,** when no instance runs 0.0.3 any more. If somebody changed their address under
  0.0.3 and then filed a ticket, a token that was sent to the old address still works, and nothing in the database shows it:

  ```sql
  DELETE FROM helpdeskAccessToken
  WHERE contactId IN (SELECT id FROM helpdeskContact WHERE userId IS NOT NULL);
  ```

  Use the names of your tables and columns, and quote them on PostgreSQL. Tokens of visitors are not touched. If you send
  tokens to people with an account, issue new ones.
- **When you send a token, issue it first and read the contact's address after that.** Issuing takes over the account's current
  address. An address you read before may be the old one.

**Tickets.** `updateHelpdeskTicket` and `assignHelpdeskTicket` answer `TICKET_CONFLICT` if the ticket went to another agent
or team while the request was under way, also if that was done by SQL or by deleting the agent in Better Auth. A ticket that a restricted
agent files while their account is deleted is no longer left assigned to them.

`docs/SECURITY.md` says what a request that is under way can still do.

**Custom repositories** keep working. They can add the new, optional `contacts.listByUser`.

No migration is needed.
