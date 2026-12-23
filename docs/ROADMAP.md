# Roadmap

Nothing on this page exists yet. The order is an intention, not a promise.

## Next

- **Email channel:** an adapter that sends agent replies through `HelpdeskEmailProvider` and matches replies
  to tickets by mail headers. Today, a host can build this on `ingestHelpdeskTicket`,
  `ingestHelpdeskMessage` and `afterMessageSend`.
- **Linking contacts:** a customer takes over the tickets they filed as a visitor. Built and taken out again before
  0.0.3, because an account can have a second owner. What it needs first is in
  [ADR 0009](DECISIONS/0009-contact-lifecycle.md#linking-a-visitors-tickets-to-an-account-deferred).
- **Better Auth 1.8** as a stable target once it is released.
- **More tested databases:** Drizzle and Prisma on SQLite, Cloudflare D1, MongoDB.

## Later

- Attachments (`HelpdeskStorageProvider`), full-text search (`HelpdeskSearchProvider`)
- Live chat: conversations without a ticket. The `ticketId` column is already nullable for this.
- Shared inboxes, routing rules, macros, automations, SLA timers
- Tags and custom fields
- IMAP synchronization, more channels
- Knowledge base, analytics

## Not planned

A dashboard, UI components, or a hosted service. The plugin stays headless.
