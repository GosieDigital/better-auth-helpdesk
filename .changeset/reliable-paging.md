---
"@gosiedigital/better-auth-helpdesk": patch
---

A reliability release. The database needs no migration.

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
