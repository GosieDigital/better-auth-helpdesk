# Size and performance

## Size

`bun run size`, which also fails the build when the gzip budget is exceeded.

|                     | ESM       | Minified | Gzip     | Budget   |
| ------------------- | --------- | -------- | -------- | -------- |
| `index.js` (server) | 100.8 KiB | 56.8 KiB | 16.6 KiB | 20.0 KiB |
| `client.js`         | 1.1 KiB   | 0.8 KiB  | 0.3 KiB  | 0.7 KiB  |

Type declarations: 167.2 KiB. No CommonJS output ([why](DECISIONS/0006-dependencies-and-esm.md)).

|                                                       | Count                                                  |
| ----------------------------------------------------- | ------------------------------------------------------ |
| Runtime dependencies                                  | 1 (`zod`)                                              |
| Transitive runtime dependencies                       | 0 (`zod` has none)                                     |
| Packages added to an application that has Better Auth | 1, this one: `zod` and `better-call` are already there |

The server budget was 11,000 bytes for 0.0.1, then 11,500 after its reviews. 0.0.3 raised it to 16,500 for restricted
agents, ticket numbers and the contact lifecycle: 4.8 KiB more, measured when they were finished. For 0.0.4 it is 20,480. That is a ceiling for the whole release, not a target.

A build takes about 0.3 seconds.

## Speed

`bun run bench`: Bun 1.5.0, Linux x64 cloud VM, in-memory SQLite. These are baselines for comparing changes on
one machine, not promises. Your database's network latency will dominate all of them.

| Operation                                 | Median  |
| ----------------------------------------- | ------- |
| scope key                                 | 0.05 µs |
| permission check, one role                | 0.07 µs |
| permission check, two roles               | 0.36 µs |
| find ticket: bare adapter                 | 46 µs   |
| find ticket: repository                   | 46 µs   |
| getSession (reference)                    | 349 µs  |
| get ticket: whole endpoint                | 567 µs  |
| list one ticket: full agent               | 627 µs  |
| list one ticket: restricted agent         | 637 µs  |
| update ticket: no hooks                   | 1228 µs |
| update ticket: before and after hook      | 1359 µs |
| file ticket: with contact lock and number | 1364 µs |

What the numbers say:

- Scope and permission checks are far below anything worth optimizing.
- The repository's mapping disappears in the noise of the adapter call it wraps.
- About half of reading a ticket is Better Auth's own session lookup, here measured as `getSession`. That part
  varied by more than half between runs.

- Each request with a session reads the user's row once more, by its primary key, because the copy in a session can be stale.
  That costs about as much as the line "find ticket: bare adapter". The table is from before this read was added.
- A request with an access token reads the contact and its account, or without an account the contact's identity, and then
  the token once more, each by an index. Sending a message does so twice.
- A signed-in user who files a ticket has their row read once more after `canSubmit`, and again after each update of their
  contact.
- Changing a user in Better Auth looks up their contacts by an index.
- Restricting an agent to assigned tickets costs nothing measurable. `ticket:read-team` adds two queries to each request,
  one for the memberships and one for the teams.
- Filing takes one more lock and one counter update than in 0.0.2. **Tickets of one scope are stored one after the other,**
  so the time from the counter to the commit limits how many a single helpdesk can take per second. This benchmark cannot
  show that limit; with the network between you and the database, measure it if you expect hundreds per second.
- A list of a team's tickets has no index of its own. In a very large scope with few tickets of that team it reads many
  rows.

- Deleting a user in Better Auth looks through all tickets and messages for their id, because no index starts with it. With
  millions of messages, delete users when little is going on.

No optimization has been made on the basis of these numbers; nothing in them called for one. Choices that
save database round trips by design: events without a listener are not stored, and events delivered right
away are stored already claimed.
