---
"@gosiedigital/better-auth-helpdesk": patch
---

Restricted agents, ticket numbers, and contacts that can be corrected, merged, exported and deleted. Better Auth's `admin()` plugin is not needed for any of it.

**This version needs a database migration, although its number looks like a patch.** Back up, run `npx auth@latest migrate` (or `generate` and your ORM's migration) **before** you deploy, then number your existing tickets once with `auth.api.numberHelpdeskTickets()`. Once you have merged or deleted a contact, 0.0.2 must not run on this database any more. [Step by step, and how to go back](https://github.com/GosieDigital/better-auth-helpdesk/blob/main/docs/UPGRADING.md)

**Check your custom roles**

- `conversation:read` alone no longer opens conversations. The role needs `ticket:read` too, or one of the new narrower permissions.
- There are eight new permissions, and a new built-in role `restricted`. Of the built-in roles, only `admin` may merge, delete and export contacts. If you already have a role called `restricted`, yours stays.
- **A role built from the exported `HELPDESK_PERMISSIONS` gets the new permissions too,** including merge, delete and export. List what it may do instead.
- The built-in `agent` may now correct a contact's name and address.

**Check your custom repository,** if you have one. It needs new methods, and the plugin does not start without them. `contacts.update` now takes a version. [What changed](https://github.com/GosieDigital/better-auth-helpdesk/blob/main/docs/PROVIDER-CONTRACTS.md#what-changed-in-003)

**New**

- Agents who see only tickets assigned to them, to their teams, or to nobody. `ticket.list` takes a `view`.
- A number for every ticket, counted per helpdesk, and `ticket.getByNumber`. Customers see it too.
- `contact.update`, `contact.merge`, `contact.delete` (`anonymize` or `erase`) and `contact.export`, each with an event and a hook; `beforeContactMerge` and `beforeContactDelete` can refuse.

Customers still cannot link tickets that they filed as visitors to an account. [Why](https://github.com/GosieDigital/better-auth-helpdesk/blob/main/docs/DECISIONS/0009-contact-lifecycle.md)

**Security-related changes**

- An idempotent repeat shows its first result only to somebody who may still see the ticket.
- When Better Auth deletes a user, the plugin removes that id from tickets, messages and contacts itself. On MySQL it stayed there before, because Better Auth creates no foreign keys.
- An access token can no longer be issued for a contact that was merged or deleted.
- A mail that is ingested again gets a new access token only while the ticket still belongs to that address.
- The outbox no longer stores the messages of your hooks' errors, which could name a person after they were deleted. [Clear the old ones once](https://github.com/GosieDigital/better-auth-helpdesk/blob/main/docs/SECURITY.md#deleting-personal-data)

- `resolveRoles`, `canSubmit` and the role mapping use the user's current row, no longer the copy in the session. That copy lacks fields with `returned: false`, and with `secondaryStorage` it stayed when you changed the row yourself, so a suspended user could keep access.
- A user banned with the optional `admin()` plugin is no agent and cannot be assigned a ticket, also if the ban was written to the database directly.
- The session of a deleted user no longer opens their tickets, also with `secondaryStorage`.

**Fixed**

- Two requests of one user no longer overwrite each other's update of the contact.
