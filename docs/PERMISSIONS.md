# Permissions

## Who is an agent

Nobody, until you say so. For each request the plugin finds the user's helpdesk roles and combines their
permissions. No permissions means no access.

| Mode          | Source of the role                                                                     | Default mapping                                               |
| ------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Single tenant | `agents.userIds` (always `admin`), or `user.role` if the `admin()` plugin is installed | `owner` and `admin` become `admin`                            |
| Organization  | The user's role in that organization                                                   | `owner` and `admin` become `admin`; **`member` gets nothing** |

```ts
helpdesk({
  tenancy: "organization",
  agents: { roleMapping: { owner: "admin", admin: "admin", member: "agent" } },
});
```

`roleMapping` replaces the default, so list every role that should have access. For anything else decide
yourself; in organization mode this runs only for verified members:

```ts
agents: {
  resolveRoles: async ({ user, scope, organizationRole }) =>
    (await isOnSupportShift(user.id)) ? "agent" : null,
}
```

Agent requests read the session from the database, not from Better Auth's cookie cache. A removed member
or a revoked session loses access with the next request.

## Built-in roles

| Permission                                                                  | `admin` | `agent` | `viewer` |
| --------------------------------------------------------------------------- | ------- | ------- | -------- |
| `ticket:read`                                                               | ✓       | ✓       | ✓        |
| `ticket:create` (needs `ticket:read`)                                       | ✓       | ✓       |          |
| `ticket:update` (needs `ticket:read`)                                       | ✓       | ✓       |          |
| `ticket:assign` (needs `ticket:read`)                                       | ✓       | ✓       |          |
| `conversation:read` (public messages)                                       | ✓       | ✓       | ✓        |
| `conversation:create` (needs `ticket:read`)                                 | ✓       | ✓       |          |
| `message:create` (needs `ticket:read`)                                      | ✓       | ✓       |          |
| `message:read-internal`                                                     | ✓       | ✓       | ✓        |
| `message:create-internal` (needs `ticket:read`)                             | ✓       | ✓       |          |
| `contact:read`                                                              | ✓       | ✓       | ✓        |
| `contact:create` (needs `contact:read` too: it returns an existing contact) | ✓       | ✓       |          |
| `helpdesk:admin` (dead events)                                              | ✓       |         |          |

Every write on a ticket answers with data of that ticket, so it needs `ticket:read` next to its own permission.
Without it the answer is `HELPDESK_FORBIDDEN`, and nothing is written. The other way round, `ticket:read` alone
allows no write. `conversation:read` alone lists a ticket's conversations and messages, but not the ticket.

Add or replace roles:

```ts
helpdesk({ roles: { trainee: ["ticket:read", "conversation:read"] } });
```

### Upgrading custom roles from 0.0.1

0.0.1 did not ask for `ticket:read` on writes, and so showed tickets to roles that must not read them. **Check every
role in `roles` that lacks `ticket:read`.** If it contains `ticket:create`, `ticket:update`, `ticket:assign`,
`conversation:create`, `message:create` or `message:create-internal`, add `ticket:read`:

```ts
helpdesk({
  roles: {
    // 0.0.1: bot: ["message:create"]
    bot: ["ticket:read", "message:create"],
    // 0.0.1: dispatcher: ["ticket:assign"]
    dispatcher: ["ticket:read", "ticket:assign"],
  },
});
```

`ticket:read` covers every ticket of the scope. If a role must not have that, do the write on your server: file
tickets and customer messages with `ingestHelpdeskTicket` and `ingestHelpdeskMessage`, which need no role.
The built-in roles `admin`, `agent` and `viewer` need no change. Neither do customers.

An agent with `ticket:read` sees every ticket of the scope. Restricting agents to their team or to assigned
tickets is on the [roadmap](ROADMAP.md).

## Customers

Customers have no permissions, only ownership: they read their own tickets and public messages, and reply.
See [SECURITY.md](SECURITY.md).
