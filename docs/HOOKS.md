# Hooks and events

These are helpdesk hooks. Better Auth's own `hooks` and `databaseHooks` keep working and are unrelated.

## Before hooks: reject an operation

`beforeTicketCreate`, `beforeTicketUpdate` (also for assignment), `beforeMessageSend`, `beforeContactMerge`,
`beforeContactDelete` (the place for a legal hold; `mergedContacts` are deleted with the contact).

```ts
import { HelpdeskError, helpdesk } from "@gosiedigital/better-auth-helpdesk";

helpdesk({
  hooks: {
    async beforeTicketCreate({ scope, actor, input }) {
      if (await looksLikeSpam(input.body)) {
        throw new HelpdeskError("OPERATION_REJECTED", "Your message was rejected");
      }
    },
  },
});
```

- They run after authorization and before the transaction. A slow hook holds no lock.
- They cannot change the input: it has already been validated.
- `HelpdeskError` and the `APIError` from `better-auth/api` reach the caller as thrown. Any other error also stops the
  operation, is logged, and reaches the caller only as `HOOK_FAILED`.
- A repeated idempotent request returns the first result without running them again. A mail that is delivered again after
  its contact was erased is not a repeat any more: it files a new ticket.
- `beforeTicketCreate` runs a second time for one request if the visitor's contact is merged, deleted or given another
  address at that moment. The ticket then goes to a new contact, which `input.contactId` names.
- A ticket's first message runs `beforeTicketCreate`, not `beforeMessageSend`.

## Do not call the helpdesk inside a Better Auth transaction

Better Auth runs some of its `databaseHooks`, such as `user.create.before`, inside its own transaction. The
helpdesk cannot join that transaction, so its API throws there. Use the matching `after` hook, which runs once
the transaction has committed. Requests that such a hook sends through `auth.handler` or over HTTP cannot be
detected; on SQLite they wait forever.

## After hooks: react to what happened

| Hook                       | Event                  | When                                                                                                              |
| -------------------------- | ---------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `afterTicketCreate`        | `ticket.created`       |                                                                                                                   |
| `afterTicketUpdate`        | `ticket.updated`       | Subject, status or priority changed. Also when a customer's reply reopens the ticket.                             |
| `afterTicketAssigned`      | `ticket.assigned`      | Agent or team changed.                                                                                            |
| `afterTicketClosed`        | `ticket.closed`        | In addition to `ticket.updated`.                                                                                  |
| `afterConversationCreated` | `conversation.created` |                                                                                                                   |
| `afterMessageSend`         | `message.sent`         | An agent wrote. **Check `visibility`** before you notify a customer.                                              |
| `afterMessageReceived`     | `message.received`     | A customer wrote.                                                                                                 |
| `afterContactUpdate`       | `contact.updated`      | An agent changed name or address. Not when an account did.                                                        |
| `afterContactMerge`        | `contact.merged`       | `sourceId` and `targetId`.                                                                                        |
| `afterContactDelete`       | `contact.deleted`      | `mode` is `anonymize` or `erase`. Delete your own copies by its id: after `erase` you cannot look it up any more. |
| `afterContactExport`       | `contact.exported`     | For every page of an export.                                                                                      |

```ts
hooks: {
  async afterMessageSend(event, { repository }) {
    if (event.data.visibility !== "public") return;
    const ticket = await repository.tickets.findById(event.scope, event.data.ticketId);
    if (ticket) await notifyCustomer(ticket, { idempotencyKey: event.id });
  },
}
```

Events carry ids. Read the record from `repository`; you get its current state, which may be newer than
the event.

### Delivery

- **Never before the commit, at least once after it.** The event is stored in the same transaction as the
  change (see [DATABASE-DESIGN.md](DATABASE-DESIGN.md) for adapters without transactions).
- A hook that throws does not affect the operation. The event is retried after 10 s, 20 s, 40 s and so on,
  up to an hour, and is **dead** after 8 attempts.
- **Deduplicate on `event.id`.** It is the same in every attempt. A repeat also happens if the process dies
  after your hook ran, or if the hook takes longer than the 60 s lease.
- **One event is one delivery.** If the realtime provider fails, the after hook runs again as well.
- The events of one operation are delivered one after the other. If the first ones use up the lease, the sweep
  delivers the rest.
- **Not exactly once.** Several sweeps at once share the events between them: each is claimed by one worker,
  for the length of the lease. After that another one may take it, whether the first has died or is only slow.
- An event whose workers all die is dead after 8 attempts too, so it cannot stop the others.
- Retrying a dead event gives it 8 new attempts.
- **Order is not guaranteed** once something is retried.
- Events nobody listens to are not stored. Adding a hook later does not replay the past.

### You must run the sweep

The first attempt happens right after the operation. Retries, and events of a crashed process, need someone
to look for them. Call this about once a minute; several workers at once are fine:

```ts
await auth.api.sweepHelpdeskOutbox({ body: { limit: 100 } });
// { delivered: 3, retrying: 1, dead: 0 }
```

With `outbox: { dispatch: "manual" }` every delivery happens in the sweep, which keeps hook latency out of
requests on platforms without background tasks.

Agents with `helpdesk:admin` can list dead events (`/helpdesk/event/list-dead`) and retry them
(`/helpdesk/event/retry`). The error is in your log. The `lastError` column only has its name and code, because a message may name a person.
