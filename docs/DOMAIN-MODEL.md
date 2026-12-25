# Domain model

```text
Scope ─┬─ Contact ──< Ticket ──< Conversation ──< Message
       │                │
       │                └──< Access token
       ├─ Counter
       └─ Outbox event
```

## Glossary

| Term               | Meaning                                                                                                |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| **Scope**          | One helpdesk, the tenant boundary: `instance:default` or `organization:<id>`.                          |
| **Agent**          | A Better Auth user with at least one helpdesk permission in a scope. Computed per request, not stored. |
| **Contact**        | A customer within one scope. May be linked to a Better Auth user, never has to be.                     |
| **Merged contact** | A contact whose tickets another one took over. Stays as the author of its messages.                    |
| **Visitor**        | A customer without a session.                                                                          |
| **Ticket**         | A customer's request and its state.                                                                    |
| **Ticket number**  | Counts the tickets of a scope from 1. For people; the id is for programs.                              |
| **View**           | A part of the tickets an agent can list: `all`, `assigned`, `team`, `unassigned`.                      |
| **Conversation**   | One thread of a ticket on one channel.                                                                 |
| **Message**        | Written by an agent or a contact. Immutable.                                                           |
| **Internal note**  | A message with visibility `internal`, for agents only.                                                 |
| **Assignment**     | The agent and/or team on a ticket: two fields and a `ticket.assigned` event, not an entity.            |
| **Access token**   | Opens one ticket for its contact, while the contact's account, if any, has the same address.           |

Avoid "user" for a customer and "customer" for an organization.

## Rules

**Ticket status** is `open`, `pending`, `resolved` or `closed`. Agents may set any of them at any time.

- A customer's reply sets the ticket to `open`. An agent's reply does not change the status.
- A closed ticket takes no public messages from anyone. An agent can reopen it, or add internal notes.
- `closedAt` is set on closing and cleared on reopening.

**Version** starts at 1 and rises when somebody changes the ticket or adds a message or conversation, but not when its
assignee is deleted or its contact merged. Send it back as
`expectedVersion` to be told (`TICKET_CONFLICT`) if anything happened in between. Without it, the update
still fails rather than overwrite a write that lands at the same moment.

**Assignee** must be an agent of the scope with `ticket:read` or `ticket:read-assigned` when assigned. Losing the role later does
not unassign their tickets, and neither does leaving the team.

**Contact identity** is unique per scope: `user:<id>` for signed-in customers, `email:<sha256 of the address>`
otherwise. The two never become one automatically: typing an address does not prove owning it.
A user's contact takes over their current name and email whenever they file a ticket. A new email it also gets as soon as
Better Auth changes it, and [the tokens for the old one end](SECURITY.md#customers).

An agent can change name and address of a contact without an account. A new address is a new claim: it is not verified,
and the old tokens end.

**Merging** moves the tickets of one contact to another. Messages and conversations keep the contact that wrote or opened
them, so their `contactId` can differ from the ticket's. The address of the merged contact is free again: whoever writes
from it later is a new contact. A merged contact cannot be changed, merged again or given tickets.

**Deleting** a contact is `anonymize` (its tickets stay) or `erase` (they do not). See
[SECURITY.md](SECURITY.md#deleting-personal-data).

**Ticket numbers** are given in the order in which tickets are stored. They can have gaps and are never given twice, also
not after a ticket was erased. A ticket from before 0.0.3 has none until it is [numbered](UPGRADING.md).

**First message.** A ticket always has one, written by whoever created the ticket.

**Idempotency keys** belong to the caller. A repeat returns the current state of the first record and
ignores the rest of the new input.
