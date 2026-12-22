# Size and performance

## Size

`bun run size`, which also fails the build when the gzip budget is exceeded.

|                     | ESM      | Minified | Gzip     | Budget   |
| ------------------- | -------- | -------- | -------- | -------- |
| `index.js` (server) | 64.4 KiB | 37.0 KiB | 11.1 KiB | 11.2 KiB |
| `client.js`         | 1.1 KiB  | 0.8 KiB  | 0.3 KiB  | 0.7 KiB  |

Type declarations: 120.1 KiB. No CommonJS output ([why](DECISIONS/0006-dependencies-and-esm.md)).

|                                                       | Count                                                  |
| ----------------------------------------------------- | ------------------------------------------------------ |
| Runtime dependencies                                  | 1 (`zod`)                                              |
| Transitive runtime dependencies                       | 0 (`zod` has none)                                     |
| Packages added to an application that has Better Auth | 1, this one: `zod` and `better-call` are already there |

The server budget was raised once, from 11,000 to 11,500 bytes, for the checks added after the security and
correctness reviews. 0.0.2 stayed within it.

A build takes about 0.3 seconds.

## Speed

`bun run bench`: Bun 1.5.0, Linux x64 cloud VM, in-memory SQLite. These are baselines for comparing changes on
one machine, not promises. Your database's network latency will dominate all of them.

| Operation                            | Median  |
| ------------------------------------ | ------- |
| scope key                            | 0.05 µs |
| permission check, one role           | 0.06 µs |
| permission check, two roles          | 0.29 µs |
| find ticket: bare adapter            | 38 µs   |
| find ticket: repository              | 38 µs   |
| getSession (reference)               | 353 µs  |
| get ticket: whole endpoint           | 548 µs  |
| update ticket: no hooks              | 1573 µs |
| update ticket: before and after hook | 1270 µs |

What the numbers say:

- Scope and permission checks are far below anything worth optimizing.
- The repository's mapping disappears in the noise of the adapter call it wraps.
- About half of reading a ticket is Better Auth's own session lookup, here measured as `getSession`. That part
  varied by more than half between runs.

No optimization has been made on the basis of these numbers; nothing in them called for one. Choices that
save database round trips by design: events without a listener are not stored, and events delivered right
away are stored already claimed.
