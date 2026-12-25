---
"@gosiedigital/better-auth-helpdesk": patch
---

Access tokens end with the address they were issued for, and a ticket is only changed by somebody who may still see it.

**Tokens.** Until now, a token kept opening its ticket after the user had changed the address it was sent to.

- The account's current address is compared each time a token is used, and again before a message is written, after your
  `beforeMessageSend` hook. That also works if you change the address by SQL.
- When Better Auth changes an address, the user's contacts in every organization get it, and their tokens are deleted.
- `issueHelpdeskAccessToken` answers `CONTACT_NOT_FOUND` if the contact's account no longer exists.
- **After the update,** tokens of accounts that have changed their address and filed no ticket since stop working. Issue
  new ones.

**Tickets.** `updateHelpdeskTicket` and `assignHelpdeskTicket` answer `TICKET_CONFLICT` if the ticket went to another agent
or team while the request was under way, also if that was done by SQL or by deleting the agent. A ticket that a restricted
agent files while their account is deleted is no longer left assigned to them.

`docs/SECURITY.md` says what a request that is under way can still do.

**Custom repositories** keep working. They can add the new, optional `contacts.listByUser`.

No migration is needed.
