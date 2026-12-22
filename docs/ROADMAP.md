# Roadmap

Nothing on this page exists yet. The order is an intention, not a promise.

## Next

- **Email channel:** an adapter that sends agent replies through `HelpdeskEmailProvider` and matches replies
  to tickets by mail headers. Today, a host can build this on `ingestHelpdeskTicket`,
  `ingestHelpdeskMessage` and `afterMessageSend`.
- **Linking contacts:** attach a visitor's tickets to an account once Better Auth has verified the address.
- **Ticket numbers** people can say on the phone, per scope.
- **Restricted agents:** only their team's or their assigned tickets.
- **Contact management:** update, merge, delete and export, for privacy requests.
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
