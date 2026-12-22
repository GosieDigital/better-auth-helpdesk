# Changelog

This project follows [Semantic Versioning](https://semver.org). Before 1.0, a minor version may contain breaking
changes. New entries are generated from [changesets](docs/RELEASING.md); do not write them here.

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
