# Security model

To report a vulnerability, use _Report a vulnerability_ on the repository's Security tab rather than a
public issue.

## Who can do what

| Caller             | Proves it with                                                                                 | Can reach                                                          |
| ------------------ | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Agent              | Better Auth session plus a helpdesk role in the scope                                          | What the role's [permissions](PERMISSIONS.md) allow, in that scope |
| Signed-in customer | Better Auth session                                                                            | Their own tickets in the named scope                               |
| Visitor            | Access token                                                                                   | One ticket                                                         |
| Server code        | Being in your process (`auth.api.ingest…`, `issue…`, `revoke…`, `sweep…`, `purge…`, `number…`) | Everything. These operations have no HTTP route.                   |

## Tenant isolation

- `src/plugin/access.ts` is the only code that turns input into a scope. For agents it looks up the
  membership and uses the organization id stored there, not the one that was sent.
- Every repository method filters by scope. The exceptions serve the outbox worker and token lookup; the
  contract marks them.
- A record in another tenant gives the same answer as one that does not exist. So does an organization you
  are not a member of.
- A pagination cursor is not signed, and clients can make one up. It only says where in a list to start. The scope,
  the owner and the visibility are filters of every query, so a made-up cursor shows nothing that the first page
  would not lead to.
- In single-tenant mode an `organizationId` in the request is ignored.

## Restricted agents

- One function, `canSeeTicket` in `src/core/visibility.ts`, decides who sees a ticket, and with it its conversations,
  messages and contact. A test goes through every endpoint of the plugin and fails for one it does not know.
- What is hidden gives the same answer as what does not exist, by id and by number.
- The assignment that was checked is part of the write's condition in the database. A ticket that is reassigned in
  between is checked again. A change or assignment of a ticket is refused with `TICKET_CONFLICT` then, also if the
  assignment was changed by SQL, or because the agent's account was deleted. For an agent with `ticket:read` the
  assignment decides nothing, so only `version` tells them: **SQL that changes a ticket should raise its `version`.**
- A repeated request with an idempotency key shows its first result only to somebody who may still see the ticket.
- Ids in a restricted agent's own requests can come from links and mails. They get "not found", and nothing is logged.
- **Ticket numbers are counted.** Whoever files two tickets can estimate how many came in between. A number opens nothing.

### Requests that are under way

An agent's account, membership and teams are read when a request begins, and not again before it writes. We cannot lock
Better Auth's rows. So a request that has passed this check can still go through after the agent has lost the right to it. The
next request is refused. What the last one can leave behind:

| Meanwhile                                        | The change of a ticket                                                                                          | An assignment                                                                        |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Ticket goes to others                            | Refused. By an agent with `ticket:read` only if `version` was raised                                            | The same                                                                             |
| Agent's account deleted                          | Refused if the ticket was assigned to them and they have no `ticket:read`, see below. Otherwise it goes through | To them: refused, and they stay on nothing. To others: like the change               |
| Agent leaves the team                            | Goes through, unless the ticket goes to others as well                                                          | Goes through. If they gave it to themselves, **they keep it**, see below             |
| Agent leaves the organization, or loses the role | Goes through                                                                                                    | Goes through. A ticket they gave to themselves stays theirs, but they cannot read it |

**An assignment outlasts the team.** Whoever has a ticket keeps it when they leave the team it belongs to, whether they got
it long ago or with their last request. The same goes for losing the organization or the role: nothing is unassigned. If
that matters, reassign their tickets after you have removed them.

**What an agent files or writes while their account is deleted** is either refused with `HELPDESK_UNAUTHORIZED`, and then
not stored, or it is stored, and then the answer is a success without them: `assigneeId: null` if the ticket was theirs, and
`authorUserId: null`. After it has stored something, a request looks for the account and removes its id if it is gone. The
agent's next request is refused (401).

- **Assigning an existing ticket** to somebody who is deleted meanwhile still answers `INVALID_ASSIGNEE`.
- **A repeated request** with an idempotency key, which finds the first one's result, is refused with `HELPDESK_UNAUTHORIZED` if
  the account is gone by then.
- **Only that. If just the role or the membership is taken away** while the repeated request is running, it ends with the rights
  it began with, like every other request, and can still return the ticket. The next one is refused.
- **One wrong answer remains:** the database stores the ticket, its confirmation is lost on the way, and the account is deleted
  at the same moment. The request cannot know that the ticket is its own and answers with an error. The id is removed.

If an account is deleted by SQL and the database has no foreign keys, its id stays on its tickets, and nothing is refused
because of that. Delete users through Better Auth.

If a process dies right after it has stored something, the id of an account that was deleted at that moment can stay where the
database has no foreign keys. [How to find and remove it.](DATABASE-DESIGN.md#ids-of-deleted-users)

## Customers

- An access token has 256 random bits, is stored as a SHA-256 hash, expires after 30 days by default, and can
  be revoked per ticket. It travels in the `x-helpdesk-token` header. The client plugin sends it to customer
  endpoints only.
- **A token ends with the address it was issued for.** If its contact belongs to an account, the account's row is read
  each time the token is used. The token opens nothing if the address is another one now, however it was changed, or if
  the account was deleted: nobody can tell any more whether it had left the address. If the row cannot be read, the
  request fails. This needs no plugin besides the helpdesk.
  - It is read again before a message is written, after your `beforeMessageSend` hook, together with the token itself. A
    request that has passed that second look still goes through: we cannot lock Better Auth's row. The same goes for
    reading: a request that looked the token up before the change may still be answered. The next one is refused.
  - When Better Auth changes the address, the contacts of the account in every organization get the new one, and their
    tokens are deleted. If you change it by SQL or in an application without this plugin, or if this step does not succeed,
    it happens with the user's next ticket or the next token you issue. Until then the old tokens are refused but
    still stored: if the account gets its old address back, they work again.
  - **Issue a token first, then read the contact, and send the token to the address you find there.** Issuing takes over the
    account's current address. If you read the contact before that, you may send a working token to the old one.
    A token that is issued while the address changes may not work, more often without transactions. Issue another.
  - Without transactions, a token that is issued for the old address at the same moment stays valid if the process also
    stops, or the database fails, before the tokens are deleted a second time. Revoke the ticket's tokens then.
  - No token can be issued for the contact of a deleted account (`CONTACT_NOT_FOUND`). If an agent has made sure that the
    address is still right, they can create a contact for it, merge the old one into that, and issue a token then. If the
    account was deleted by SQL and the database has no foreign keys, the contact still names it, and the merge answers
    `CONTACT_MANAGED_BY_ACCOUNT` until you set its `userId` to `NULL`.
  - A visitor has no account, so nobody can know that they gave up their address. Revoke the token, or change the contact.
- A mail that is ingested again with `issueAccessToken` gets a new token, also after you revoked the first one, but only
  while the ticket still belongs to that address.
- Whoever has the token has the ticket. Treat links that contain one like passwords.
- A visitor's address is a claim. It is stored with `emailVerified: false` and never joined to an account by itself.
  Show agents that flag. The name is a claim too: the first one given for an address stays.
- Customer responses are built from allow-lists. Internal notes, assignee, priority and agents' ids are not
  in them, nor is `updatedAt`, which would show when a note was written.
  With `generateId: "serial"`, a gap between the ids of two messages can still hint at one. Random ids do not.
- Sessions are read from where Better Auth stores them, not from the cookie cache, so a revoked session stops working at
  once. `canSubmit` gets the user's current row from the database, not the copy in the session.
- A visitor's ticket and its token are only written while the contact still has the address that was typed. If an agent
  changes the address at that moment, the ticket goes to a new contact for the old address.
- Responses with data are marked `Cache-Control: no-store`.

## Deleting personal data

| `mode`      | Contact                                                    | Tickets and messages                                          |
| ----------- | ---------------------------------------------------------- | ------------------------------------------------------------- |
| `anonymize` | Stays without name, address and user, also those merged in | Stay as they are, **including what people wrote in the text** |
| `erase`     | Deleted, also those merged in                              | Deleted with everything in them, agents' messages included    |

- Both end the contact's access tokens. Neither can be undone. A later request from the address starts a new contact.
- **What neither can reach:** backups, your database's and your application's logs, and whatever your hooks, realtime
  provider and mail server have copied. Use `afterContactDelete` for your own copies.
- Undelivered events stay in the outbox until they are delivered. They hold ids, no names and no text.
  Before 0.0.3 the `lastError` column also held the messages of your hooks' errors, which may name somebody. Clear those
  once: `UPDATE helpdeskOutbox SET lastError = NULL` on SQLite and MySQL, `UPDATE "helpdeskOutbox" SET "lastError" = NULL`
  on PostgreSQL, with the names of your tables and columns.
- After `anonymize`, a ticket that came by mail keeps a hash of the address together with the mail's `idempotencyKey`, so
  that a repeated mail is recognized. Whoever has the database and that key can test whether an address is the one.
  `erase` removes it.
- **An erasure can answer `CONTACT_CONFLICT`,** and has then deleted nothing. Somebody has merged another
  contact into it meanwhile, which `beforeContactDelete` has not seen. Try again. Filing tickets without pause does not
  cause this answer. On MySQL, it can make the erasure hold others up, see [DATABASE-DESIGN.md](DATABASE-DESIGN.md#two-rules-for-whoever-changes-this).
- Both need real transactions and refuse with `TRANSACTIONS_REQUIRED` otherwise.
- The user account is Better Auth's. Deleting it does not delete the contact, only the reference. Do both, contact first.
- An export has what the helpdesk knows about the contact, a page of tickets at a time. Agents' ids are left out. Their
  messages are not, and neither are other people's names in the text. It is not a snapshot.
- This is a tool for privacy requests. Whether the result satisfies a law is for you to decide.

**Merging** moves tickets and never rewrites who wrote a message. The contact that was merged stays as a record, and its
tokens end. A contact that belongs to an account can only be the target: otherwise one account would get the tickets of
another. Merging cannot be undone.

**Before you merge a visitor into an account, make sure it is the same person.** Whoever can sign in to the account reads
the tickets from then on. An equal address proves nothing, and neither does `emailVerified`: somebody can register an
address that is not theirs, wait until its owner clicks the verification mail, and keep their password. That is also why
customers cannot link their earlier tickets to an account themselves
([ADR 0009](DECISIONS/0009-contact-lifecycle.md#linking-a-visitors-tickets-to-an-account-deferred)). Ask in the ticket:
only its customer can answer there.

## Your responsibilities

- **Public forms:** if you set `allowAnonymous`, use `canSubmit` for a captcha. The plugin sets limits of 5
  tickets and 20 messages a minute per client, but Better Auth enforces rate limits only in production by
  default, and only as well as it can see the client's IP address.
- **Message bodies are plain text from strangers.** They are stored as sent. Escape them when you render them.
  Subjects and names cannot contain line breaks or other control characters.
- **`ingestHelpdeskMessage` trusts you** to have matched the sender. A `From` header alone proves nothing.
- **Hooks and realtime events** include internal notes. Check `visibility`.
- **Deleting an organization:** call `purgeHelpdeskOrganization`, for example from the organization plugin's
  `afterDeleteOrganization` hook. Its access tokens stop working at once, but the data stays until then.
- **Deleting a user** through Better Auth keeps their contact with its name and address, and removes them as assignee and
  author. Delete the contact as well if you have to. Rows deleted by other means keep the old id, unless the database has
  foreign keys. Either way, the contact's tokens open nothing any more.

## Not covered

No encryption of message bodies beyond what your database does, and no audit log of who read what. Exports, merges and
deletions produce events with the agent's id; keep them if you need a record.
