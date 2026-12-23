# 8. Restricted access is narrower permissions, and lists are read one view at a time

`ticket:read` still means every ticket of the scope. `ticket:read-assigned`, `ticket:read-team` and
`ticket:read-unassigned` each grant a part. `contact:read-visible` grants the contacts of visible tickets.

- **Not a `restricted` flag on a role.** Permissions are a union. With two roles, a flag would take away what the other
  role grants, or be ignored. Permissions only ever add.
- **Forgotten code fails closed.** A check that still asks for `ticket:read` refuses a restricted agent.
- **One function decides:** `canSeeTicket` in `core/visibility.ts`. `loadTicket` and `loadConversation` call it, so no
  operation can answer with a ticket without it.
- **Writes repeat the check in the database.** The assignee and team that were checked are guards of the write. If they
  changed, the ticket is loaded and checked again.
- **`conversation:read` alone no longer opens conversations.** It used to open all of them, which would be a way around
  every restriction. This breaks custom roles that have it without a ticket permission.

## Views instead of one combined list

"Mine, my teams', or nobody's" cannot be one query: "nobody's" is itself two conditions, and `where` lists do not nest.
A list therefore has one view: `all`, `assigned`, `team` or `unassigned`. Each is a list of ANDs behind the scope.

- **Not an `OR` group.** The adapters of Better Auth 1.7.21 to 1.8.0-beta.13 combine a list as
  `(every AND) AND (any OR)`, so one group would not void the scope filter there. But this is not documented, and an
  adapter that does it differently would open other tenants. The rule against `OR` stays.
- **Not three queries merged by us.** Only the database can order ids consistently. See ADR 0005.
- **Not a stored copy of the visibility.** It would have to follow user deletions and changes by other tools.

The view and the client's filters are separate parts of the query. A filter can narrow a view, never replace it.
