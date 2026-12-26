# Provider contracts

| Contract                                                                                              | Status                                                                                                               |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `HelpdeskRepository`                                                                                  | Used. Default on the Better Auth adapter; replace it with the `repository` option.                                   |
| `HelpdeskRealtimeProvider`                                                                            | Used, optional: `providers.realtime`.                                                                                |
| `HelpdeskEmailProvider`, `HelpdeskStorageProvider`, `HelpdeskQueueProvider`, `HelpdeskSearchProvider` | Types only. Nothing calls them, and there is no option to pass one. They show the intended direction and may change. |

## Your own repository

```ts
helpdesk({ repository: myRepository });
```

Implement [`HelpdeskRepository`](../src/repositories/contract.ts); the rules are in its comments. The
plugin then adds no tables to the Better Auth schema. Users, members and teams are still read through
Better Auth.

Copy [`tests/repository-contract.ts`](../tests/repository-contract.ts) into your project and run it against
your implementation. It covers the parts that are easy to get wrong: scope isolation, races, equal
timestamps while paging, rollback, outbox leases, guards, locks and what merging and erasing leave behind.

### What changed in 0.0.3

The plugin checks at startup that every new method exists and refuses to start otherwise. It cannot check behaviour; the
contract tests do.

- **New:** `tickets.findByNumber`, `.reassignContact`, `.listUnnumbered`, `.assignNumber`; `counters.ensure`, `.next`;
  `contacts.lock`, `.markMerged`, `.anonymize`, `.erase`; `accessTokens.deleteByContact`; `forgetUser`.
- **Changed:** `contacts.update` takes a `{ version }` guard and can return `null`. `contacts.findOrCreate` returns the
  new fields of `Contact`. `contacts.list` leaves out merged and anonymized contacts unless asked for `mergedIntoId`.
- **Must not be ignored:** `within` in `tickets.list` and `contactId`, `assigneeId` and `teamId` in the guard of
  `tickets.update`. They are what keeps restricted agents out. An implementation that skips them shows every ticket.
- **`guard` in `contacts.lock` too.** The database has to compare it with the current row, after waiting for other
  transactions. A merge, a visitor's ticket and its token rely on it. Reading the contact first and comparing in code is
  not enough: MySQL then returns the row from before the wait.
- `tickets.create` gets `number`, unique within the scope.
- `purge` also deletes the counter.

### What changed after 0.0.3

- **New and optional:** `contacts.listByUser`, a _system_ method that returns the contacts of a user in every scope. A
  repository without it works, and its tokens are as safe: they are compared with the account whenever they are used. The
  contacts of an account whose address changes get the new one later, with the next ticket or token.
- When an account's address changes, `contacts.lock`, `accessTokens.deleteByContact`, `contacts.update` and once more
  `accessTokens.deleteByContact` run in one transaction, in this order.
- **New and optional, all or none:** `contacts.hold`, `tickets.idsByContact`, and `ticketIds` and `mergedIds` as the third and
  fourth argument of `contacts.erase`. They let MySQL delete and merge without locking gaps between rows.
  - **`hold(scope, id, guard)`** locks a contact as `lock` does, under the same conditions, until the transaction ends. It
    returns whether it did, and **must not read:** on MySQL, the first read of a transaction decides what it sees.
  - **`hold` is the switch.** Without it, merging and erasing call your methods as in 0.0.3, and `idsByContact` is not asked.
  - With `hold` and `idsByContact`, an erasure no longer moves the tickets of merged contacts before. `erase` gets the
    ids of all of them, and has to delete these tickets too. If you find one that is not in the list, return -1.
  - **After four times -1, `erase` gets an empty `ticketIds` and the ids of the merged contacts as `mergedIds`.** Lock the
    contact, then all tickets of it and of these by their contact, before you read anything, and do not return -1. If you
    ignore `mergedIds`, the erasure ends with `CONTACT_CONFLICT` instead, and nothing is lost.
  - `lock` has not changed.
- **`forgetUser` is no longer called inside of `transaction`,** so that each of its steps sees what is committed by then. If
  yours has to be all or nothing, open a transaction in it. It must also repeat what lost a deadlock, for example against
  an erasure. Your `transaction` no longer does that for it.
- `anonymize` is now called before `accessTokens.deleteByContact`, not after it.

## Realtime

```ts
helpdesk({
  providers: {
    realtime: {
      async publish(event) {
        const internal = "visibility" in event.data && event.data.visibility === "internal";
        await pusher.trigger(`agents-${event.scope.id}`, event.type, event.data);
        if (!internal && "ticketId" in event.data) {
          await pusher.trigger(`ticket-${event.data.ticketId}`, event.type, event.data);
        }
      },
    },
  },
});
```

`publish` gets every event, at least once, after the commit. If it throws, the event is retried together
with its after hook. If you would rather drop a missed push than repeat it, catch the error yourself.
Your realtime service has to authorize channel subscriptions itself.
