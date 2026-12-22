# 4. Adapter transactions and an outbox

A change and its events are written in one `adapter.transaction()`. A dispatcher delivers the events after the
commit and removes them once delivered.

- **`adapter.transaction`, not `runWithTransaction`.** The latter would join a transaction the host has already
  open, but only `@better-auth/core` exports it, which we do not depend on. We detect an open one with
  `getCurrentAdapter` and refuse to run: on SQLite a second transaction would wait for the first forever, and
  elsewhere a ticket would survive the host's rollback. Calls through `auth.handler` hide the open transaction
  from us, so this check cannot catch them.
- **Capability is detected, not assumed.** Without real transactions the plugin still works, with a warning.
  Refusing to start would exclude D1 and the default Drizzle and Prisma setups. `requireTransactions` makes
  it strict.
- **Before hooks run outside the transaction.** They are host code of unknown duration, and an adapter may run
  the callback twice.
- **Claims use one compare-and-set** on `attempts` plus a time lease, because portable adapters have no
  `SELECT ... FOR UPDATE SKIP LOCKED`. Therefore delivery is at least once, never exactly once.
- **Events are stored already claimed** when they will be delivered right away, which saves one write each.
- **Events without a listener are not stored**, so an installation without hooks pays nothing.
