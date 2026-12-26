# Size and performance

## Size

`bun run size`, which also fails the build when the gzip budget is exceeded.

|                     | ESM       | Minified | Gzip     | Budget   |
| ------------------- | --------- | -------- | -------- | -------- |
| `index.js` (server) | 104.3 KiB | 58.5 KiB | 17.2 KiB | 20.0 KiB |
| `client.js`         | 1.1 KiB   | 0.8 KiB  | 0.3 KiB  | 0.7 KiB  |

Type declarations: 169.3 KiB. No CommonJS output ([why](DECISIONS/0006-dependencies-and-esm.md)).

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

No optimization has been made on the basis of the numbers above; nothing in them called for one. Choices that
save database round trips by design: events without a listener are not stored, and events delivered right
away are stored already claimed.

## While somebody is deleted

`bun scripts/bench-scale.ts mysql|postgres default|serial <tickets>`, by hand, with a disposable server. Eight visitors and
agents file and reply without pause, none of them about whoever is deleted, while another process deletes or merges.
"Slowest" is the slowest of their requests during the operation. "Waited" counts waits for a lock that the operation held,
seen by asking the database about every 3 ms, so very short ones are missed. Server and application on one machine with
4 CPUs, MySQL with its default buffer pool of 128 MiB. One series each, so take the numbers as an order of magnitude.

**100,000 tickets with 1,000,000 messages,** requests of others in ms:

| Database, ids         | Meanwhile                      | It took (median) | p50 | p95 | p99 | Slowest    | Waited |
| --------------------- | ------------------------------ | ---------------- | --- | --- | --- | ---------- | ------ |
| MySQL 8.0, random     | nothing                        |                  | 18  | 31  | 37  | 57         |        |
|                       | erasing 20 tickets             | 0.11 s           | 24  | 57  | 64  | 108        | 0      |
|                       | erasing 1,000                  | 9.7 s            | 25  | 63  | 75  | 135        | 0      |
|                       | **erasing 10,000**             | 64 s             | 32  | 91  | 112 | **60,012** | 3      |
| MySQL 8.0, serial     | nothing                        |                  | 16  | 28  | 35  | 78         |        |
|                       | erasing 20                     | 0.02 s           | 22  | 43  | 51  | 85         | 0      |
|                       | erasing 1,000                  | 1.0 s            | 19  | 42  | 53  | 63         | 0      |
|                       | erasing 10,000                 | 15 s             | 18  | 39  | 53  | 97         | 0      |
| MySQL 8.4, random     | nothing                        |                  | 18  | 32  | 54  | 212        |        |
|                       | erasing 20                     | 0.10 s           | 21  | 47  | 71  | 86         | 0      |
|                       | erasing 1,000                  | 6.0 s            | 23  | 66  | 90  | 131        | 0      |
|                       | **erasing 10,000**             | 44 s             | 25  | 74  | 109 | **31,763** | 3      |
|                       | the same, `READ COMMITTED`     | 55 s             | 26  | 79  | 117 | 360        | 0      |
|                       | the same, buffer pool of 2 GiB | 13 s             | 21  | 59  | 74  | **4,600**  | 2      |
| MySQL 8.4, serial     | nothing                        |                  | 16  | 29  | 37  | 47         |        |
|                       | erasing 20                     | 0.02 s           | 21  | 45  | 56  | 119        | 0      |
|                       | erasing 1,000                  | 0.9 s            | 19  | 43  | 56  | 72         | 0      |
|                       | erasing 10,000                 | 7.7 s            | 20  | 43  | 61  | 104        | 0      |
| PostgreSQL 16, random | nothing                        |                  | 9   | 21  | 29  | 43         |        |
|                       | erasing 1,000                  | 0.4 s            | 9   | 24  | 32  | 48         | 0      |
|                       | erasing 10,000                 | 4.1 s            | 10  | 26  | 39  | 106        | 0      |
| PostgreSQL 16, serial | nothing                        |                  | 9   | 22  | 35  | 164        |        |
|                       | erasing 1,000                  | 0.3 s            | 9   | 23  | 34  | 66         | 0      |
|                       | erasing 10,000                 | 2.7 s            | 10  | 25  | 34  | 71         | 0      |

Merging 1,000 tickets (0.05 to 0.2 s), deleting a user with 10,000 tickets (0.3 to 3 s) and deleting users without any (5 ms)
made nobody wait, and no request took longer than 80 ms.

**On MySQL with random ids, erasing thousands of tickets can still stop a whole helpdesk.** In each of our series one visitor
got stuck, held the counter of the tickets, and all others of that helpdesk queued behind them until the erasure was
finished. On MySQL 8.0, seven requests failed after 50 seconds. [Why, and what to
do](DATABASE-DESIGN.md#who-still-waits).

**With 1,000,000 tickets and 5,000,000 messages,** nobody waited either on PostgreSQL with random ids and on MySQL 8.4 with
serial ones. Erasing 10,000 tickets took 3.1 and 4.2 s, and 50,000 took 21 and 20 s. The slowest request of others was 481 ms
on PostgreSQL, while contacts with 20 tickets were erased, and 146 ms on MySQL. MySQL with random ids has not been measured
at this size.

**150 tickets with 1,500 messages,** MySQL reads and locks the whole table. 40 runs each, erasing 75 tickets:

| Database, ids         | Without: p50, p95, p99, slowest | Meanwhile: p50, p95, p99, slowest | Waited | Longest wait |
| --------------------- | ------------------------------- | --------------------------------- | ------ | ------------ |
| MySQL 8.0, random     | 16, 32, 43, 116                 | 58, 89, 100, 116                  | 117    | ~75 ms       |
| MySQL 8.0, serial     | 17, 33, 42, 89                  | 42, 70, 81, 84                    | 130    | ~45 ms       |
| MySQL 8.4, random     | 22, 50, 70, 132                 | 75, 102, 113, 128                 | 106    | ~75 ms       |
| MySQL 8.4, serial     | 16, 33, 44, 94                  | 42, 71, 77, 85                    | 124    | ~59 ms       |
| PostgreSQL 16, random | 10, 25, 37, 94                  | 11, 25, 35, 49                    | 0      |              |

Merging 75 tickets made others wait up to 14 ms there, anonymizing and deleting an idle user not at all. **With 500 tickets,**
one of about 2,000 requests waited, 91 ms on MySQL 8.0 and 64 ms on 8.4, both with random ids.

**The fifth attempt to erase** locks by contact. It is only needed if somebody files for that contact without pause, which
nobody did above. For this measurement, we changed a copy of the code so that every
erasure went straight to it. One series each, the slowest request of the others in ms:

| Database, ids         | Erasing 20 | 1,000 | 10,000                          | 75 of 150         |
| --------------------- | ---------- | ----- | ------------------------------- | ----------------- |
| MySQL 8.4, random     | 168        | 278   | **41,996,** 7 waited, took 40 s | 109, wait ~72 ms  |
| MySQL 8.4, serial     | 82         | 313   | **6,598,** 2 waited, took 7 s   | 92, wait ~56 ms   |
| PostgreSQL 16, random | 58         | 283   | 131, nobody waited, took 4 s    | 44, nobody waited |

So with it, large erasures hold others up on MySQL with serial ids, too. `READ COMMITTED` helps against its locks on gaps.

**Compared with 0.0.3,** 100,000 tickets, random ids, "slowest" is the slowest request of others:

| Operation                       | 0.0.3, MySQL 8.4     | Now, MySQL 8.4            | 0.0.3, PostgreSQL               | Now, PostgreSQL |
| ------------------------------- | -------------------- | ------------------------- | ------------------------------- | --------------- |
| Deleting a user without tickets | 2.7 s, slowest 5.5 s | **5 ms,** slowest 65 ms   | 0.26 s                          | **5 ms**        |
| Deleting a user with 10,000     | 3.3 s, slowest 3.1 s | **1.3 s,** slowest 77 ms  | 0.6 s                           | 0.4 s           |
| Erasing 20 tickets              | 0.09 s               | 0.10 s                    | 0.46 s                          | **0.01 s**      |
| Erasing 1,000                   | 2.8 s, slowest 1.1 s | **6.0 s,** slowest 0.13 s | 15 s                            | **0.4 s**       |
| Erasing 10,000                  | 19 s, slowest 19 s   | **44 s, slowest 32 s**    | not finished when we stopped it | **4.1 s**       |
| Erasing 75 of 150 tickets, wait | ~26 ms               | ~75 ms                    |                                 |                 |

So on MySQL with random ids an erasure takes about twice as long as in 0.0.3, also with 1,000 tickets (6.0 instead of 2.8 s), because it looks for each row before it
deletes it. The nine indexes alone, without writing by id, made ten requests wait for it instead of three.

Filing a ticket takes as long as before: five alternating runs of 2,000 each had medians of 5.0 to 5.9 ms before and 5.1 to
5.4 ms now on MySQL 8.4, and 3.0 to 6.0 and 2.9 to 5.2 ms on PostgreSQL.
