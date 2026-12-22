# Provider contracts

| Contract                                                                                              | Status in 0.0.1                                                                                                      |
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
timestamps while paging, rollback, and outbox leases.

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
