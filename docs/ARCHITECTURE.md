# Architecture

```text
 HTTP / auth.api                                       host's cron
       │                                                    │
 ┌─────▼──────────────── plugin/ ───────────────────────────▼─┐
 │ endpoints.ts   validate → resolve access → call → shape    │  knows Better Auth and zod
 │ access.ts      session, token, organization → scope, actor │
 └─────┬──────────────────────────────────────────────┬───────┘
 ┌─────▼──────── core/ ─────────┐        ┌────────────▼────────┐
 │ service.ts  rules, ownership │───────▶│ events/dispatcher   │  know neither
 └─────┬────────────────────────┘        └───┬─────────────┬───┘
 ┌─────▼───── repositories/contract.ts ──────▼───┐   after hooks,
 │ better-auth.ts (default)  or  your own        │   realtime provider
 └───────────────────────────────────────────────┘
```

Dependencies point downwards only. `core/` can be read and tested without knowing Better Auth, and
a Better Auth change stays inside `plugin/` and `repositories/better-auth.ts`.

## One request

1. Better Auth routes it, applies its rate limit and CSRF checks, and zod validates the input.
2. `access.ts` builds a `HelpdeskAccess`: a **scope** (which tenant) and an **actor** (an agent with
   permissions, or a customer). This is the only code that turns client input into a scope.
3. The service checks the permission, loads the record within the scope, and checks ownership.
4. The before hook runs. It can still stop everything, and holds no transaction open.
5. One transaction writes the change and its outbox events.
6. After the commit, events go to after hooks and the realtime provider. Better Auth's
   `backgroundTasks` handler takes this over if configured; otherwise the request waits for it.
7. The endpoint returns the record: whole for agents, allow-listed fields for customers.

## State

The plugin keeps none between requests except compiled roles and wiring, cached per Better Auth
adapter. Any number of processes can run it.

## Decisions

| ADR                                                   |                                                               |
| ----------------------------------------------------- | ------------------------------------------------------------- |
| [0001](DECISIONS/0001-one-scope-column.md)            | One scope column instead of two                               |
| [0002](DECISIONS/0002-own-permission-system.md)       | A permission system separate from organization access control |
| [0003](DECISIONS/0003-customers-are-contacts.md)      | Customers are contacts; visitors get one-ticket tokens        |
| [0004](DECISIONS/0004-transactions-and-outbox.md)     | Adapter transactions and an outbox                            |
| [0005](DECISIONS/0005-cursor-without-nested-where.md) | Cursors that remember ids                                     |
| [0006](DECISIONS/0006-dependencies-and-esm.md)        | zod as a regular dependency, ESM only                         |
