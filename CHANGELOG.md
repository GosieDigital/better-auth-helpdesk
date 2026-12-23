# Changelog

This project follows [Semantic Versioning](https://semver.org). Before 1.0, a minor version may contain breaking
changes. New entries are generated from [changesets](docs/RELEASING.md); do not write them here.

## 0.0.3

### Patch Changes

- 12c7bc1: Restricted agents, ticket numbers, and contacts that can be corrected, merged, exported and deleted. Better Auth's `admin()` plugin is not needed for any of it.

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

## 0.0.2

### Patch Changes

- 6a471cb: A reliability release. The database needs no migration.

  **Before you upgrade: check your custom roles.** Creating or changing a ticket, adding a conversation and writing a message now need `ticket:read` next to their own permission, because the answer contains data of the ticket. A role like `["message:create"]` has to become `["ticket:read", "message:create"]`. The built-in roles need no change. [How to upgrade](https://github.com/GosieDigital/better-auth-helpdesk/blob/main/docs/PERMISSIONS.md#upgrading-custom-roles-from-001)

  **Fixed**
  - Paging no longer stops after about 150 items with the same timestamp, for example after a bulk import.
  - Malformed ids and cursors with impossible values are answered with an error of status 400 instead of 500 on PostgreSQL and MySQL.
  - Messages that contain NUL characters can be stored on PostgreSQL. The characters are removed.
  - Visitors' access tokens stop working as soon as their organization is deleted, not only once its helpdesk is purged.
  - A custom role without `ticket:read` could still see data of a ticket in the answers to its writes.
  - A fresh `npm install` no longer adds a second copy of `better-call`.
  - A repeated request with an idempotency key gets the stored message even if the ticket was closed in the meantime.

  **Changed**
  - The plugin warns at startup about Prisma on MySQL, where concurrent updates can overwrite each other. That combination is not supported.
  - Cursors from 0.0.1 are refused with `INVALID_CURSOR`. Load the first page again.

  Now tested in CI: MySQL, Drizzle on PostgreSQL and MySQL, and Prisma on PostgreSQL.

## 0.0.1

First version.

- Tickets, conversations, messages, internal notes and contacts as a Better Auth plugin
- One helpdesk per application, or one per Better Auth organization
- Roles and permissions mapped from Better Auth roles
- Customers without accounts, through one-ticket access tokens
- Before hooks that reject; after hooks and a realtime provider fed by a transactional outbox
- Optimistic locking, idempotency keys, cursor pagination
- Typed server API and client plugin
- Repository contract with a default implementation on the Better Auth database adapter

Supports Better Auth 1.7.21 and later 1.7 releases, and 1.8.0-beta.13 experimentally.
