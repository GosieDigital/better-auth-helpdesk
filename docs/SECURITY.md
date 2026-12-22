# Security model

To report a vulnerability, use _Report a vulnerability_ on the repository's Security tab rather than a
public issue.

## Who can do what

| Caller             | Proves it with                                                                      | Can reach                                                          |
| ------------------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Agent              | Better Auth session plus a helpdesk role in the scope                               | What the role's [permissions](PERMISSIONS.md) allow, in that scope |
| Signed-in customer | Better Auth session                                                                 | Their own tickets in the named scope                               |
| Visitor            | Access token                                                                        | One ticket                                                         |
| Server code        | Being in your process (`auth.api.ingest…`, `issue…`, `revoke…`, `sweep…`, `purge…`) | Everything. These operations have no HTTP route.                   |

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

## Customers

- An access token has 256 random bits, is stored as a SHA-256 hash, expires after 30 days by default, and can
  be revoked per ticket. It travels in the `x-helpdesk-token` header. The client plugin sends it to customer
  endpoints only.
- Whoever has the token has the ticket. Treat links that contain one like passwords.
- A visitor's address is a claim. It is stored with `emailVerified: false` and never joined to an account.
  Show agents that flag. The name is a claim too: the first one given for an address stays.
- Customer responses are built from allow-lists. Internal notes, assignee, priority and agents' ids are not
  in them, nor is `updatedAt`, which would show when a note was written.
  With `generateId: "serial"`, a gap between the ids of two messages can still hint at one. Random ids do not.
- Sessions are checked against the database, not the cookie cache, so a revoked session stops working at once.
- Responses with data are marked `Cache-Control: no-store`.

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
- **Deleting a user** keeps their contact's name and address. Erasing single contacts is on the roadmap.

## Not covered

No encryption of message bodies beyond what your database does, and no audit log of who read what.
