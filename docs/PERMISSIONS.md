# Permissions

## Who is an agent

Nobody, until you say so. For each request the plugin finds the user's helpdesk roles and combines their
permissions. No permissions means no access.

**Better Auth's `admin()` plugin is not needed.** `resolveRoles` connects any user and role system you have; `userIds`
is the shortest way to a first admin. `user.role` is only looked at if that plugin is installed.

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

The type of this function is exported as `HelpdeskRoleResolver`. It is also asked whether somebody can be assigned to a
ticket. Then there is no request of theirs, which is why it gets a user and no session. It is not called for ticket tokens.

Agent requests read the session from where Better Auth stores it, not from its cookie cache, and then the user and their
membership from the database. A removed member, a revoked session, a banned user or a changed role therefore counts
from the next request on, also if you use `secondaryStorage` and change the row yourself. `resolveRoles` gets that row
with all additional fields, also those with `returned: false`. If you mark suspended users with a field of your own,
`resolveRoles` has to check it. A user banned with Better Auth's optional `admin()` plugin is no agent, whatever
`resolveRoles` says. A request that is already running keeps the permissions
it started with.

## Built-in roles

| Permission                                                                          | `admin` | `agent` | `restricted` | `viewer` |
| ----------------------------------------------------------------------------------- | ------- | ------- | ------------ | -------- |
| `ticket:read`: every ticket                                                         | ✓       | ✓       |              | ✓        |
| `ticket:read-assigned`: tickets assigned to the agent                               | ✓       | ✓       | ✓            |          |
| `ticket:read-team`: tickets assigned to one of their teams                          | ✓       | ✓       | ✓            |          |
| `ticket:read-unassigned`: tickets without agent and team                            | ✓       | ✓       |              |          |
| `ticket:create`                                                                     | ✓       | ✓       | ✓            |          |
| `ticket:update`                                                                     | ✓       | ✓       | ✓            |          |
| `ticket:assign`                                                                     | ✓       | ✓       | ✓            |          |
| `conversation:read`: public messages                                                | ✓       | ✓       | ✓            | ✓        |
| `conversation:create`                                                               | ✓       | ✓       | ✓            |          |
| `message:create`                                                                    | ✓       | ✓       | ✓            |          |
| `message:read-internal`                                                             | ✓       | ✓       | ✓            | ✓        |
| `message:create-internal`                                                           | ✓       | ✓       | ✓            |          |
| `contact:read`: every contact                                                       | ✓       | ✓       |              | ✓        |
| `contact:read-visible`: single contacts with a ticket the agent can see             | ✓       | ✓       | ✓            |          |
| `contact:create` (needs `contact:read`: it returns an existing contact)             | ✓       | ✓       |              |          |
| `contact:update` (needs `contact:read`)                                             | ✓       | ✓       |              |          |
| `contact:merge` (needs `contact:read` and `ticket:read`)                            | ✓       |         |              |          |
| `contact:delete` (needs `contact:read` and `ticket:read`)                           | ✓       |         |              |          |
| `contact:export` (needs also `contact:read`, `ticket:read` and `conversation:read`) | ✓       |         |              |          |
| `helpdesk:admin`: dead events                                                       | ✓       |         |              |          |

**Everything about a ticket needs permission to see it**, next to the permission named above: `ticket:read`, or a
narrower one that covers this ticket. Without any of them the answer is `HELPDESK_FORBIDDEN`. If there is one, but not
for this ticket, the answer is `TICKET_NOT_FOUND`, exactly as for a ticket that does not exist. Exporting internal notes
needs `message:read-internal` too.

Permissions only add up. An agent with two roles can do what either of them allows.

Add or replace roles:

```ts
helpdesk({ roles: { trainee: ["ticket:read", "conversation:read"] } });
```

**List what a role may do, not what it may not.** `HELPDESK_PERMISSIONS` grows with new versions, and a role made by leaving
something out of it grows too. Since 0.0.3 this role can merge, erase and export contacts:

```ts
// Do not do this.
helpdesk({ roles: { lead: HELPDESK_PERMISSIONS.filter((p) => p !== "helpdesk:admin") } });
```

`agent.me` returns the `permissions` of the signed-in agent, if you want to check yours.

A role you define under a built-in name replaces the built-in one. If you defined your own before 0.0.3, see
[UPGRADING.md](UPGRADING.md).

## Restricted agents

The built-in role `restricted` sees tickets that are assigned to the agent, or to a Better Auth team they are in. To let
them also pick up what belongs to nobody, define a role with `ticket:read-unassigned`:

```ts
import { DEFAULT_ROLES, helpdesk } from "@gosiedigital/better-auth-helpdesk";

helpdesk({
  roles: { restricted: [...DEFAULT_ROLES.restricted, "ticket:read-unassigned"] },
});
```

- **A list shows one view:** `all`, `assigned`, `team` or `unassigned`. Without `view` it is the widest one the agent
  has, in this order. A UI for restricted agents needs a tab for each view. Filters narrow a view and never widen it.
  Agents with `ticket:read` may use every view.
- **The filter `unassigned` is not the view `unassigned`.** The filter asks for tickets without an agent, also if they belong to
  a team. The view shows only tickets without an agent **and** without a team.
- **Teams are read for each request,** and only those of the ticket's organization count. Who leaves a team loses its
  tickets with the next request. Without the organization plugin nobody has a team.
- **Assigning a ticket away takes it away,** also in the middle of an operation: a message that is being written to it is
  refused.
- **Filing a ticket:** for a contact they can see, and it is assigned to them. Somebody who may only see unassigned
  tickets files it unassigned.
- **Contacts:** they can open the contact of a ticket they see. They cannot list or search contacts, which would show who
  else writes to you.
- **They can assign** to any agent or team, and lose sight of the ticket that way. Leave out `ticket:assign` if only
  others should hand out work.
- **A contact can hint at activity:** if a signed-in customer changed their name or address, their contact follows when they
  next file a ticket, whoever may see that ticket. Gaps between ticket numbers show that there are others.
- Events and hooks run on your server and are not restricted.

## Customers

Customers have no permissions, only ownership: they read their own tickets and public messages, and reply.
See [SECURITY.md](SECURITY.md).

## Upgrading custom roles from 0.0.1

Moved to [UPGRADING.md](UPGRADING.md#from-001-to-002).
