# Specification: v0.0.3

## Problem

An application that already uses Better Auth and wants customer support has to buy a separate
helpdesk (second user database, second bill, data elsewhere) or build one. This plugin adds the
helpdesk's data model, rules and API to the application itself. The application brings the UI.

## In scope

1. **Plugin.** `helpdesk()` for the server, `helpdeskClient()` for the client. Endpoints, tables,
   rate limits and error codes come through Better Auth's own extension points.
2. **Tenancy.** One helpdesk per application (default, no organization plugin needed) or one per Better
   Auth organization. Same code path for both.
3. **Agents.** Better Auth users with a helpdesk role. Nobody is an agent until configuration says so.
   Roles can be restricted to assigned, team or unassigned tickets.
4. **Customers.** Contacts that need no account. They follow a ticket with an access token, or with
   their session if they have one.
5. **Tickets.** Create, read, list with filters, update, assign to an agent or team, optimistic locking. A
   number per scope that people can say on the phone.
6. **Conversations and messages.** Several conversations per ticket; public messages and internal notes.
7. **Contacts.** Correct, merge, export, anonymize and erase.
8. **Hooks and events.** Before hooks reject. After hooks receive committed events at least once,
   through an outbox.
9. **Repository contract** with a default implementation on the Better Auth adapter.
10. **Realtime provider**, wired. **Email, storage, queue and search** as unwired design previews.

Not in scope: everything in [ROADMAP.md](ROADMAP.md). In particular there is no email sending or
receiving, live chat, attachments, macros, automations, SLAs, search, analytics or UI.

Better Auth itself is the only requirement. The `admin()` plugin is never needed, and `organization()` only for one
helpdesk per organization.

## Acceptance criteria

Each is proved by the named test file. "contract" is `tests/repository-contract.ts` and "integration" is
`tests/integration-suite.ts`, "teams" is `tests/organization-suite.ts`. All run on SQLite, PostgreSQL and MySQL, and through Drizzle and Prisma.

| Criterion                                                                                 | Proof                                |
| ----------------------------------------------------------------------------------------- | ------------------------------------ |
| The package builds, imports and initializes from its tarball on Node.js                   | `scripts/package-smoke.sh`           |
| Public types resolve without hoisting, in NodeNext and bundler resolution                 | `tests/package/types.ts`             |
| Every single-tenant test runs on Better Auth alone, without `admin()` or `organization()` | `core-only.test.ts`, integration     |
| Single-tenant mode works without the organization plugin and creates none of its tables   | `single-tenant.test.ts`              |
| Organization mode needs the plugin, says so clearly, and adds no duplicate tables         | `organization.test.ts`               |
| Cross-tenant reads and writes are rejected in every agent operation                       | `organization.test.ts`, contract     |
| Client-supplied organization ids grant nothing and reveal nothing                         | `organization.test.ts`               |
| Operations without session, role or permission are rejected                               | `single-tenant.test.ts`              |
| Customers work without an account; a token opens one ticket only                          | `customers.test.ts`                  |
| Internal notes and internal fields never reach customers                                  | `customers.test.ts`                  |
| Before hooks reject, and nothing is written                                               | `single-tenant.test.ts`              |
| After hooks cannot affect committed results; failures retry, then die visibly             | `events.test.ts`                     |
| Data and events are stored atomically where the adapter has transactions                  | `events.test.ts`, contract           |
| Concurrent writers do not overwrite each other                                            | `single-tenant.test.ts`, contract    |
| Idempotent requests create one record, also when they race                                | `single-tenant.test.ts`, integration |
| No endpoint shows or changes a ticket outside of a restricted agent's view, also in races | `visibility.test.ts`, teams          |
| Ticket numbers are unique per scope with 50 concurrent requests and a concurrent backfill | integration, contract                |
| A merge loses no ticket, whatever runs at the same time, and keeps every author           | `contacts.test.ts`, integration      |
| Erasing leaves nothing behind, also without foreign keys and with 1,000 tickets           | integration, contract                |
| A database filled by the published 0.0.2 upgrades without losing anything                 | `scripts/upgrade.sh`                 |
| Every supported Better Auth version passes the whole suite (three of them in CI)          | `scripts/compat.sh`                  |

## Implementation tasks of 0.0.1

The build order and its dependencies, kept as a map of the code. All are done.

| #   | Task                                           | Depends on | Done when                                      |
| --- | ---------------------------------------------- | ---------- | ---------------------------------------------- |
| 1   | Toolchain, package exports, CI                 | –          | `bun run check` runs from a fresh checkout     |
| 2   | Scope, permissions, errors, entities (`core/`) | 1          | Types compile; roles resolve in constant time  |
| 3   | Repository contract and default implementation | 2          | Contract suite passes on SQLite and PostgreSQL |
| 4   | Domain service                                 | 3          | All rules enforced without Better Auth imports |
| 5   | Outbox dispatcher, hooks                       | 3          | Retry, lease and dead-letter tests pass        |
| 6   | Schema, access resolution, endpoints           | 4, 5       | Tenant and permission tests pass               |
| 7   | Customer endpoints and access tokens           | 6          | Token isolation tests pass                     |
| 8   | Client plugin                                  | 6          | Typed calls work over HTTP                     |
| 9   | Compatibility, packaging, size, benchmarks     | 8          | All release suites pass                        |
| 10  | Independent review, documentation              | 9          | Findings fixed or documented                   |
