# 7. Ticket numbers come from a counter row per scope

Each scope has one row in `helpdeskCounter`. Filing a ticket increments it with `incrementOne`, in the transaction that
stores the ticket.

- **Not `MAX(number) + 1`:** it reuses the number of a deleted last ticket, and collides under load.
- **Not a database sequence:** no portable API, and one per organization is not manageable. One for everybody would show
  each tenant the total volume.
- **Not a random code:** it hides the volume, but is harder to say on the phone and has no order.
- **Uniqueness is one column,** `numberKey` = `<scopeKey>#<number>`. Better Auth refuses a unique compound index over an
  optional column, and `number` must be optional because tickets from 0.0.2 have none.
- **Lock order:** contacts, tickets, counter, inserts. The counter is taken directly before the inserts, because it makes
  the creations of one scope wait for each other until the commit.
- **Gaps are allowed, reuse is not.** The counter never goes down. It is deleted only when its scope is purged.
- **A number is not a permission.** Looking one up runs the same check as an id. Customers see the number of their own
  tickets, and can therefore estimate how many are filed. We accept that: a number for the phone is useless otherwise.
