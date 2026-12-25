# Compatibility

A version counts as supported when the type check and the whole test suite pass on it. `bun run test:compat <version>`
installs it into an isolated copy and runs both. **CI does this for three versions only.** The others were run by hand
before the release, and nothing repeats that automatically.

| Better Auth   | Status           | In every CI run | By hand for 0.0.3 | better-call | zod                 |
| ------------- | ---------------- | --------------- | ----------------- | ----------- | ------------------- |
| 1.7.21        | Oldest supported | **Yes**         | Yes               | 1.4.5       | 4.3.6 (our minimum) |
| 1.7.22–1.7.30 | Supported        | No              | Yes, each of them | 1.4.5–1.4.6 | 4.6.7               |
| 1.7.31        | Stable target    | **Yes**         | Yes               | 1.4.6       | 4.6.7               |
| 1.8.0-beta.13 | Experimental     | **Yes**         | Yes               | 1.4.6       | 4.6.7               |

These runs use SQLite. By hand means: on 2026-12-22, before 0.0.3, with Bun 1.5.0 on Linux x64. On that day 1.7.31 was the newest
stable release and 1.8.0-beta.13 the newest beta.

The peer range excludes 1.8.0 itself on purpose: it is not out, so it is not tested. The range does admit later
betas of 1.8.0, which are not tested either.

## Databases

All with Better Auth 1.7.31. Other Better Auth versions were not combined with these databases.

| Database   | Through                                                      | In every CI run | By hand for 0.0.3 | Command                 |
| ---------- | ------------------------------------------------------------ | --------------- | ----------------- | ----------------------- |
| SQLite     | `bun:sqlite`                                                 | Yes             | Yes               | `bun run test`          |
| PostgreSQL | `pg` 8.23                                                    | 16              | 16                | `bun run test:postgres` |
| MySQL      | `mysql2` 3.27                                                | 8.4             | 8.0               | `bun run test:mysql`    |
| PostgreSQL | Drizzle 0.45.4, `transaction: true`                          | 16              | 16                | `bun run test:orm`      |
| MySQL      | Drizzle 0.45.4, `transaction: true`                          | 8.4             | 8.0               | `bun run test:orm`      |
| PostgreSQL | Prisma 7.10.1 with `@prisma/adapter-pg`, `transaction: true` | 16              | 16                | `bun run test:orm`      |

Each run of these covers single-tenant mode on Better Auth alone, and organizations with teams.

**Upgrades from the published 0.0.2** (`bun run test:upgrade`, in every CI run): Better Auth's migration on SQLite,
PostgreSQL and MySQL, `drizzle-kit generate` and `migrate` on PostgreSQL and MySQL, and `prisma migrate diff` on PostgreSQL.

**Better Auth's plugins:** none is required. `admin()` is tested as an option, `organization()` with teams for
organization mode.

**`mysql2` has to count the rows that an update found,** not those that it changed. That is its default. With
`flags: ["-FOUND_ROWS"]` no ticket can be filed and no contact merged, in 0.0.3 as well.

**Not supported,** because of known defects: Prisma on MySQL, Drizzle with synchronous SQLite drivers, SQL Server.
**Not tested:** everything else, including MariaDB, MongoDB, Cloudflare D1, `better-sqlite3`, Prisma on SQLite, and
UUID or serial ids through Drizzle or Prisma. Reasons and details:
[DATABASE-DESIGN.md](DATABASE-DESIGN.md#what-is-guaranteed-depends-on-your-adapter).

## Package managers

`bun run test:package` installs the packed tarball into an empty project, runs server and client, and compiles against
the types with `nodenext` and `bundler` resolution. CI does this on every run, for each of these with Better Auth 1.7.31
and 1.8.0-beta.13:

| Installed with             | Runs on      |
| -------------------------- | ------------ |
| npm                        | Node.js      |
| Bun                        | Node.js, Bun |
| pnpm, without any hoisting | Node.js      |

Yarn is not tested. `better-call` is an optional peer: our types name it, our code never imports it, and Better Auth
always installs it.

## Why not 1.7.0

Releases up to 1.7.20 turn a `null` filter on a foreign key into `0` when ids are serial numbers, so the list
of unassigned tickets comes back empty. In addition, in the releases tested up to 1.7.4 the client drops the
visitor's token. Both work in 1.7.21, so we raised the minimum instead of carrying workarounds.

## What we use from Better Auth

| API                                                                                                                        | Import               |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `createAuthEndpoint` (including `.serverOnly`), `sensitiveSessionMiddleware`, `getAuthoritativeSessionFromCtx`, `APIError` | `better-auth/api`    |
| `getCurrentAdapter`                                                                                                        | `better-auth`        |
| `mergeSchema`                                                                                                              | `better-auth/db`     |
| Types: `BetterAuthPlugin`, `AuthContext`, `DBAdapter`, `Where`, `User` and others                                          | `better-auth`        |
| Type: `BetterAuthClientPlugin`                                                                                             | `better-auth/client` |
| Tables `user`, `organization`, `member`, `team` and `teamMember`, read through the adapter                                 | –                    |

Between 1.7.31 and 1.8.0-beta.13, the adapter, transaction, schema and client plugin types we use do not
differ. No version switches exist in the code.

## Runtimes

| Runtime    | Verification                                                                           |
| ---------- | -------------------------------------------------------------------------------------- |
| Node.js 22 | The packed package, server and client (`bun run test:package`)                         |
| Bun 1.5    | The whole suite, and the packed package                                                |
| Others     | Not tested. The code uses only web standard APIs (`crypto.subtle`, `Headers`, `btoa`). |
