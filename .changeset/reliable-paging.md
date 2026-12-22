---
"@gosiedigital/better-auth-helpdesk": patch
---

A reliability release. There is nothing to migrate.

**Fixed**

- Paging no longer stops after about 150 items with the same timestamp, for example after a bulk import.
- Malformed ids and forged cursors are answered with an error of status 400 instead of 500 on PostgreSQL and MySQL.
- Messages that contain NUL characters can be stored on PostgreSQL. The characters are removed.
- Visitors' access tokens stop working as soon as their organization is deleted, not only once its helpdesk is purged.
- A custom role without `ticket:read` could still see a ticket in the answer when it changed one or wrote a message.
- A fresh `npm install` no longer adds a second copy of `better-call`.
- A repeated request with an idempotency key gets the stored message even if the ticket was closed in the meantime.

**Changed**

- The plugin warns at startup about Prisma on MySQL, where concurrent updates can overwrite each other. That combination is not supported.
- Cursors from 0.0.1 are refused with `INVALID_CURSOR`. Load the first page again.
- Custom roles that change tickets or write messages need `ticket:read`, for example `["ticket:read", "message:create"]` for a bot.

Now tested in CI: MySQL, Drizzle on PostgreSQL and MySQL, and Prisma on PostgreSQL.
