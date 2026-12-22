---
name: gosiedigital-helpdesk-development
description: Architecture rules and conventions of the Better Auth Helpdesk plugin. Use before changing anything in src/ or tests/, adding a dependency, endpoint, table, permission or event, or reviewing such a change.
---

# Developing the helpdesk plugin

It is a headless Better Auth plugin: no UI, no separate service, no framework. If a change needs
one of those, it belongs in the host application. What is in scope: `docs/SPECIFICATION.md`. What
is deliberately later: `docs/ROADMAP.md`.

## Layers

`plugin/` → `core/` → `repositories/contract.ts`. Dependencies point that way only.

- `core/` never imports Better Auth or zod. It enforces every permission and ownership rule.
- `plugin/access.ts` is the only place that turns client input into a `HelpdeskScope`.
- `plugin/endpoints.ts` validates, resolves access, calls the service, shapes the response. No rules.
- `repositories/better-auth.ts` is the only file that builds adapter queries.

## Rules that are easy to break

- **Scope:** store the id the database returned, never the one the client sent. A new repository
  method takes `scope` first, or is documented as *system* in the contract.
- **`where` clauses cannot nest, and we never use `connector: "OR"`.** The bundled adapters read a list as
  `(every AND) AND (any OR)`, but Better Auth does not document it, and an adapter that joins them
  differently would void the scope filter. See ADR 0008.
- **Transactions:** inside `repository.transaction`, use only the repository you are given. The outer
  one deadlocks on single-connection databases. The callback may run twice, so keep side effects out.
  Hooks run before it, deliveries after it.
- **Guarded writes** use `incrementOne`. Better Auth documents `update` as not race-safe.
- **Not found and not yours are the same error**, with the same text.
- **Customers get allow-listed fields** (`toCustomer*`). Adding a field there is a disclosure decision.
- **Event payloads hold ids**, never message text or contact details.
- **`user.role` counts only if the `admin()` plugin is installed.**

## Better Auth

Import from `better-auth`, `better-auth/api`, `better-auth/db` or `better-auth/client` only: no
`@better-auth/core`, no `dist` paths. Look APIs up (Context7, or the installed `.d.mts` files) before
using them. A supported version is one `bun run test:compat` passes on; see `docs/COMPATIBILITY.md`.

## Dependencies

`zod` is the only runtime dependency. Another one needs an ADR that says why the host or 20 lines of
code cannot do it. The gzip budget in `scripts/size.ts` fails the build; raise it only knowingly.

## Tests

- Test first (`test-driven-development`). Use a real Better Auth instance from `tests/harness.ts`.
- A storage behaviour goes in `tests/repository-contract.ts`, a race in `tests/integration-suite.ts`, teams in
  `tests/organization-suite.ts`. All three run on every database.
- Single-tenant tests run without `admin()` and `organization()`. Keep it that way.
- A security rule needs a test that fails when the rule is deleted. Delete it once and look.
- Before saying it works: `bun run check`. Before a release also `test:compat`, `test:package`,
  `test:postgres`.

## Adding things

- **Endpoint:** `/helpdesk/<noun>/<verb>`, GET or POST; add GET paths to `pathMethods` in `client.ts`, and a case to
  `tests/visibility.test.ts`, which fails until you do.
- **Permission:** `core/permissions.ts`, then decide which built-in roles get it, then `docs/PERMISSIONS.md`.
- **Event:** `events/events.ts` and `AFTER_HOOKS`; the compiler finds the rest.
- **Column:** optional or with a `defaultValue`, or existing installations cannot migrate. `test:upgrade` shows it.
