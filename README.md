# Better Auth Helpdesk

A headless helpdesk for applications that use [Better Auth](https://www.better-auth.com). It adds tickets,
conversations, internal notes, contacts and permissions to the auth server and database you already have. You build
the UI, or none.

> **This is an early version.** It has no email, live chat, attachments, automations or search yet. See the
> [roadmap](docs/ROADMAP.md).

- **No second system.** Agents are your Better Auth users. Tables live next to your user table.
- **Customers need no account.** A visitor gets a token that opens their ticket and nothing else.
- **Single or multi-tenant.** One helpdesk for your app, or one per Better Auth organization.
- **Hooks that do not lose events.** After hooks run from an outbox, with retries.
- **Small.** About 15.9 KiB gzipped on the server, 0.3 KiB on the client; `zod` is the only dependency.

## Install

```bash
npm install @gosiedigital/better-auth-helpdesk
```

Needs Better Auth 1.7.21 or later in the 1.7 line. 1.8.0-beta.13 works too, as an
[experimental](docs/COMPATIBILITY.md) target. ESM only.

## Set up

```ts
// auth.ts
import { helpdesk } from "@gosiedigital/better-auth-helpdesk";
import { betterAuth } from "better-auth";

export const auth = betterAuth({
  database, // what you already have
  plugins: [
    helpdesk({
      agents: {
        // Your own answer to "who works in support?". Asked on every request.
        resolveRoles: async ({ user }) => ((await isSupportStaff(user.id)) ? "agent" : null),
      },
      customers: { allowAnonymous: true },
    }),
  ],
});
```

**No other plugin is needed.** Better Auth's `admin()` plugin is optional: if you already use it, map its roles instead,
with `agents: { roleMapping: { admin: "admin", support: "agent" } }`. For a fixed list, use `agents: { userIds: [...] }`.
[More about roles](docs/PERMISSIONS.md)

Create the tables the way you do for any Better Auth plugin:

```bash
npx auth@latest migrate
```

With Drizzle or Prisma use `generate` instead, and **set `transaction: true` in the adapter options**. It is off by
default, and without it a crash can leave half-written tickets.

| Database   | Better Auth directly  | Drizzle                         | Prisma     |
| ---------- | --------------------- | ------------------------------- | ---------- |
| PostgreSQL | Tested (`pg`)         | Tested                          | Tested     |
| MySQL      | Tested (`mysql2`)     | Tested                          | Do not use |
| SQLite     | Tested (`bun:sqlite`) | Synchronous drivers: do not use | Not tested |

[Details, reasons and other databases](docs/DATABASE-DESIGN.md)

```ts
// auth-client.ts
import { helpdeskClient } from "@gosiedigital/better-auth-helpdesk/client";
import { createAuthClient } from "better-auth/client"; // or /react, /vue, /svelte, ...

export const authClient = createAuthClient({
  plugins: [helpdeskClient({ customerToken: () => localStorage.getItem("ticket-token") })],
});
```

## Use

**A visitor asks for help:**

```ts
const { data } = await authClient.helpdesk.customer.ticket.create({
  email: "ada@example.com",
  subject: "Where is my order?",
  body: "It should have arrived on Monday.",
});
if (data?.accessToken) localStorage.setItem("ticket-token", data.accessToken); // shown only once
```

**An agent answers:**

```ts
const { data: inbox } = await authClient.helpdesk.ticket.list({
  query: { status: ["open", "pending"], unassigned: true },
});
const ticket = inbox?.items[0];
if (ticket) {
  const { data: threads } = await authClient.helpdesk.conversation.list({
    query: { ticketId: ticket.id },
  });
  await authClient.helpdesk.message.send({
    conversationId: threads?.items[0]?.id ?? "",
    body: "It ships today.",
  });
  await authClient.helpdesk.ticket.update({ ticketId: ticket.id, status: "resolved" });
}
```

**Someone calls about ticket 1042:** `authClient.helpdesk.ticket.getByNumber({ query: { number: 1042 } })`. Every ticket
has a number, counted per helpdesk, and customers see it too.

**Your server reacts:** hooks go into the plugin options.

```ts
helpdesk({
  hooks: {
    async afterMessageReceived(event, { repository }) {
      const ticket = await repository.tickets.findById(event.scope, event.data.ticketId);
      await notifyTeam(`New message on "${ticket?.subject}"`, { idempotencyKey: event.id });
    },
  },
});
```

Failed hooks are retried by a sweep that **you run about once a minute**, from cron or a scheduled function:

```ts
await auth.api.sweepHelpdeskOutbox();
```

## One helpdesk per organization

```ts
plugins: [
  organization(),
  helpdesk({
    tenancy: "organization",
    agents: { roleMapping: { owner: "admin", admin: "admin", member: "agent" } },
    customers: { canSubmit: ({ scope }) => hasPublicHelpdesk(scope.id) },
  }),
];
```

Calls use the active organization, or the `organizationId` you pass. By default ordinary members have no access and
organizations accept no customer tickets, because only you know which of them should.

## Agents who see only a part

The role `restricted` works on tickets that are assigned to the agent or one of their Better Auth teams. Everything else
does not exist for them.

```ts
agents: { roleMapping: { owner: "admin", admin: "agent", member: "restricted" } }
```

Lists show one view at a time: `ticket.list({ query: { view: "team" } })`, or `assigned`, `unassigned`, `all`.
[Details](docs/PERMISSIONS.md#restricted-agents)

## Privacy requests

Admins can correct, merge, export and delete contacts. Deleting has no default: `anonymize` keeps the tickets without the
person, `erase` removes them too. [What each one covers, and what it does not](docs/SECURITY.md#deleting-personal-data)

## API

Every operation exists as `auth.api.<name>()` on the server and `authClient.helpdesk.<path>()` on the client.

| Agents          | Server                                                                                                                                                                    | Client                                                                       |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Own permissions | `getHelpdeskAgent`                                                                                                                                                        | `agent.me`                                                                   |
| Tickets         | `createHelpdeskTicket`, `getHelpdeskTicket`, `getHelpdeskTicketByNumber`, `listHelpdeskTickets`, `updateHelpdeskTicket`, `assignHelpdeskTicket`                           | `ticket.create`, `.get`, `.getByNumber`, `.list`, `.update`, `.assign`       |
| Conversations   | `createHelpdeskConversation`, `listHelpdeskConversations`                                                                                                                 | `conversation.create`, `.list`                                               |
| Messages        | `sendHelpdeskMessage`, `listHelpdeskMessages`                                                                                                                             | `message.send`, `.list`                                                      |
| Contacts        | `createHelpdeskContact`, `getHelpdeskContact`, `listHelpdeskContacts`, `updateHelpdeskContact`, `mergeHelpdeskContacts`, `deleteHelpdeskContact`, `exportHelpdeskContact` | `contact.create`, `.get`, `.list`, `.update`, `.merge`, `.delete`, `.export` |
| Failed events   | `listHelpdeskDeadEvents`, `retryHelpdeskEvent`                                                                                                                            | `event.listDead`, `.retry`                                                   |

| Customers     | Server                                                                                     | Client                                    |
| ------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------- |
| Tickets       | `createHelpdeskCustomerTicket`, `getHelpdeskCustomerTicket`, `listHelpdeskCustomerTickets` | `customer.ticket.create`, `.get`, `.list` |
| Conversations | `listHelpdeskCustomerConversations`                                                        | `customer.conversation.list`              |
| Messages      | `sendHelpdeskCustomerMessage`, `listHelpdeskCustomerMessages`                              | `customer.message.send`, `.list`          |

| Server only                                              |                                                        |
| -------------------------------------------------------- | ------------------------------------------------------ |
| `ingestHelpdeskTicket`, `ingestHelpdeskMessage`          | File what arrived elsewhere, such as an email          |
| `issueHelpdeskAccessToken`, `revokeHelpdeskAccessTokens` | Tokens for links in your notifications                 |
| `sweepHelpdeskOutbox`                                    | Deliver due events                                     |
| `purgeHelpdeskOrganization`                              | Delete a deleted organization's helpdesk               |
| `numberHelpdeskTickets`                                  | Once, after an [upgrade from 0.0.2](docs/UPGRADING.md) |

Lists return `{ items, nextCursor }`; pass `nextCursor` back as `cursor`. All options are documented in
[`HelpdeskOptions`](src/plugin/options.ts).

## Documentation

[Upgrading](docs/UPGRADING.md) · [Permissions](docs/PERMISSIONS.md) · [Hooks and events](docs/HOOKS.md) · [Security model](docs/SECURITY.md) ·
[Database and transactions](docs/DATABASE-DESIGN.md) · [Domain model](docs/DOMAIN-MODEL.md) ·
[Provider contracts](docs/PROVIDER-CONTRACTS.md) · [Compatibility](docs/COMPATIBILITY.md) ·
[Performance](docs/PERFORMANCE.md) · [Architecture](docs/ARCHITECTURE.md) · [Specification](docs/SPECIFICATION.md) ·
[Contributing](CONTRIBUTING.md)

## License

[MIT](LICENSE)
