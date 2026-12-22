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
| `ticket:create`                                                             | ✓       | ✓       |          |
| `ticket:update`                                                             | ✓       | ✓       |          |
| `ticket:assign`                                                             | ✓       | ✓       |          |
| `conversation:read` (public messages)                                       | ✓       | ✓       | ✓        |
| `conversation:create`                                                       | ✓       | ✓       |          |
| `message:create`                                                            | ✓       | ✓       |          |
| `message:read-internal`                                                     | ✓       | ✓       | ✓        |
| `message:create-internal`                                                   | ✓       | ✓       |          |
| `contact:read`                                                              | ✓       | ✓       | ✓        |
| `contact:create` (needs `contact:read` too: it returns an existing contact) | ✓       | ✓       |          |
| `helpdesk:admin` (dead events)                                              | ✓       |         |          |

Changing a ticket or writing a message returns the ticket. So `ticket:update`, `ticket:assign`, `message:create`
and `message:create-internal` need `ticket:read` too.

Add or replace roles:

```ts
helpdesk({ roles: { trainee: ["ticket:read", "conversation:read"] } });
```

An agent with `ticket:read` sees every ticket of the scope. Restricting agents to their team or to assigned
tickets is on the [roadmap](ROADMAP.md).

## Customers

Customers have no permissions, only ownership: they read their own tickets and public messages, and reply.
See [SECURITY.md](SECURITY.md).
