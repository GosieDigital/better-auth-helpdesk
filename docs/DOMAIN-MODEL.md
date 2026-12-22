# Domain model

```text
Scope ─┬─ Contact ──< Ticket ──< Conversation ──< Message
       │                │
       │                └──< Access token
       └─ Outbox event
```

## Glossary

| Term              | Meaning                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| **Scope**         | One helpdesk, the tenant boundary: `instance:default` or `organization:<id>`.                          |
| **Agent**         | A Better Auth user with at least one helpdesk permission in a scope. Computed per request, not stored. |
| **Contact**       | A customer within one scope. May be linked to a Better Auth user, never has to be.                     |
| **Visitor**       | A customer without a session.                                                                          |
| **Ticket**        | A customer's request and its state.                                                                    |
| **Conversation**  | One thread of a ticket on one channel.                                                                 |
| **Message**       | Written by an agent or a contact. Immutable.                                                           |
| **Internal note** | A message with visibility `internal`, for agents only.                                                 |
| **Assignment**    | The agent and/or team on a ticket: two fields and a `ticket.assigned` event, not an entity.            |
| **Access token**  | Opens one ticket for its contact.                                                                      |

Avoid "user" for a customer and "customer" for an organization.

## Rules

**Ticket status** is `open`, `pending`, `resolved` or `closed`. Agents may set any of them at any time.

- A customer's reply sets the ticket to `open`. An agent's reply does not change the status.
- A closed ticket takes no public messages from anyone. An agent can reopen it, or add internal notes.
- `closedAt` is set on closing and cleared on reopening.

**Version** starts at 1 and rises with every write to the ticket, including messages. Send it back as
`expectedVersion` to be told (`TICKET_CONFLICT`) if anything happened in between. Without it, the update
still fails rather than overwrite a write that lands at the same moment.

**Assignee** must be an agent of the scope with `ticket:read` when assigned. Losing the role later does
not unassign their tickets.

**Contact identity** is unique per scope: `user:<id>` for signed-in customers, `email:<sha256 of the address>`
otherwise. The two are never merged automatically: typing an address does not prove owning it.
A user's contact takes over their current name and email whenever they file a ticket, not in between.

**First message.** A ticket always has one, written by whoever created the ticket.

**Idempotency keys** belong to the caller. A repeat returns the current state of the first record and
ignores the rest of the new input.
