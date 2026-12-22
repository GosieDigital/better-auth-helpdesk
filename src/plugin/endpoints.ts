import { type AuthContext, type GenericEndpointContext, getCurrentAdapter } from "better-auth";
import { APIError, createAuthEndpoint, sensitiveSessionMiddleware } from "better-auth/api";
import * as z from "zod";
import { HelpdeskError } from "../core/errors.js";
import { emailContact } from "../core/service.js";
import {
  type Conversation,
  type HelpdeskAccess,
  MESSAGE_VISIBILITIES,
  type Message,
  type Page,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  type Ticket,
} from "../core/types.js";
import type { OutboxRecord } from "../repositories/contract.js";
import { SINGLE_LINE } from "../shared/ids.js";
import { agentAccess, customerAccess, publicScope, submitterAccess } from "./access.js";
import type { HelpdeskRuntime } from "./runtime.js";

const id = z.string().max(128).regex(SINGLE_LINE);
// Both end up in mail headers, where a line break would start a new one.
const singleLine = z.string().trim().min(1).max(200).regex(SINGLE_LINE, "Must be a single line");
const subject = singleLine;
// 20k UTF-16 units stay under the 64 KiB of a MySQL TEXT column in the worst case.
const body = z
  .string()
  // PostgreSQL cannot store NUL, and mail does contain it.
  .overwrite((text) => text.replaceAll("\0", "").trim())
  .min(1)
  .max(20_000);
const email = z.email().max(254);
const name = singleLine;
const channel = z.string().regex(/^[a-z0-9-]{1,32}$/);
const status = z.enum(TICKET_STATUSES);
const priority = z.enum(TICKET_PRIORITIES);
const order = z.enum(["asc", "desc"]);
const version = z.number().int().positive();
const idempotencyKey = z.string().min(8).max(255);

/** Organization mode only; ignored in single-tenant mode. Defaults to the active organization. */
const tenant = { organizationId: id.optional() };
const page = {
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(8192).optional(),
};
/** `?status=open` and `?status=open&status=pending` both arrive here. */
const oneOrMany = <T extends z.ZodType>(item: T) =>
  z.union([item.transform((value) => [value]), z.array(item).min(1).max(10)]);

const session = [sensitiveSessionMiddleware];
/** On every route: a cache cannot know that the token header decides the response. */
const metadata = { noStore: true } as const;

export function createEndpoints(runtimeFor: (context: AuthContext) => HelpdeskRuntime) {
  const respond = createRespond(runtimeFor);
  type Session = Parameters<typeof agentAccess>[1];
  /** Shared shape of every agent endpoint: resolve access, run the operation, map errors. */
  const asAgent = <T>(
    ctx: { context: AuthContext & { session: Session } },
    organizationId: string | undefined,
    run: (service: HelpdeskRuntime["service"], access: HelpdeskAccess) => Promise<T>,
  ) =>
    respond(ctx, async (runtime) =>
      run(runtime.service, await agentAccess(runtime, ctx.context.session, organizationId)),
    );
  const asCustomer = <T>(
    ctx: GenericEndpointContext,
    organizationId: string | undefined,
    run: (service: HelpdeskRuntime["service"], access: HelpdeskAccess) => Promise<T>,
  ) =>
    respond(ctx, async (runtime) =>
      run(runtime.service, await customerAccess(runtime, ctx, organizationId)),
    );

  return {
    // ---- Agents: a Better Auth session with a helpdesk role ----

    getHelpdeskAgent: createAuthEndpoint(
      "/helpdesk/agent/me",
      { method: "GET", use: session, metadata, query: z.object(tenant).optional() },
      async (ctx) =>
        ctx.json(
          await asAgent(ctx, ctx.query?.organizationId, async (_, { scope, actor }) => ({
            userId: actor.type === "agent" ? actor.userId : null,
            organizationId: scope.type === "organization" ? scope.id : null,
            permissions: actor.type === "agent" ? [...actor.permissions] : [],
          })),
        ),
    ),

    createHelpdeskTicket: createAuthEndpoint(
      "/helpdesk/ticket/create",
      {
        method: "POST",
        use: session,
        metadata,
        body: z.object({
          ...tenant,
          contactId: id,
          subject,
          body,
          priority: priority.optional(),
          channel: channel.optional(),
          idempotencyKey: idempotencyKey.optional(),
        }),
      },
      async (ctx) =>
        ctx.json(
          await asAgent(ctx, ctx.body.organizationId, async (service, access) => {
            const { ticket, conversation } = await service.createTicket(access, ctx.body);
            return { ticket, conversation };
          }),
        ),
    ),

    getHelpdeskTicket: createAuthEndpoint(
      "/helpdesk/ticket/get",
      { method: "GET", use: session, metadata, query: z.object({ ...tenant, ticketId: id }) },
      async (ctx) =>
        ctx.json(
          await asAgent(ctx, ctx.query.organizationId, (service, access) =>
            service.getTicket(access, ctx.query.ticketId),
          ),
        ),
    ),

    listHelpdeskTickets: createAuthEndpoint(
      "/helpdesk/ticket/list",
      {
        method: "GET",
        use: session,
        metadata,
        query: z
          .object({
            ...tenant,
            ...page,
            status: oneOrMany(status).optional(),
            priority: oneOrMany(priority).optional(),
            assigneeId: id.optional(),
            /** Query strings cannot carry null, so "nobody" needs its own flag. */
            unassigned: z.union([z.boolean(), z.stringbool()]).optional(),
            teamId: id.optional(),
            contactId: id.optional(),
            sortBy: z.enum(["createdAt", "updatedAt"]).default("updatedAt"),
            order: order.default("desc"),
          })
          .prefault({}),
      },
      async (ctx) =>
        ctx.json(
          await asAgent(ctx, ctx.query.organizationId, (service, access) => {
            const { organizationId: _, unassigned, assigneeId, ...query } = ctx.query;
            return service.listTickets(access, {
              ...definedOnly(query),
              ...(unassigned ? { assigneeId: null } : assigneeId && { assigneeId }),
            });
          }),
        ),
    ),

    updateHelpdeskTicket: createAuthEndpoint(
      "/helpdesk/ticket/update",
      {
        method: "POST",
        use: session,
        metadata,
        body: z.object({
          ...tenant,
          ticketId: id,
          subject: subject.optional(),
          status: status.optional(),
          priority: priority.optional(),
          expectedVersion: version.optional(),
        }),
      },
      async (ctx) =>
        ctx.json(
          await asAgent(ctx, ctx.body.organizationId, (service, access) =>
            service.updateTicket(access, ctx.body),
          ),
        ),
    ),

    assignHelpdeskTicket: createAuthEndpoint(
      "/helpdesk/ticket/assign",
      {
        method: "POST",
        use: session,
        metadata,
        body: z.object({
          ...tenant,
          ticketId: id,
          /** Null unassigns; omitted leaves unchanged. */
          assigneeId: id.nullish(),
          teamId: id.nullish(),
          expectedVersion: version.optional(),
        }),
      },
      async (ctx) =>
        ctx.json(
          await asAgent(ctx, ctx.body.organizationId, (service, access) =>
            service.assignTicket(access, ctx.body),
          ),
        ),
    ),

    createHelpdeskConversation: createAuthEndpoint(
      "/helpdesk/conversation/create",
      {
        method: "POST",
        use: session,
        metadata,
        body: z.object({ ...tenant, ticketId: id, channel }),
      },
      async (ctx) =>
        ctx.json(
          await asAgent(ctx, ctx.body.organizationId, (service, access) =>
            service.createConversation(access, ctx.body),
          ),
        ),
    ),

    listHelpdeskConversations: createAuthEndpoint(
      "/helpdesk/conversation/list",
      {
        method: "GET",
        use: session,
        metadata,
        query: z.object({ ...tenant, ...page, ticketId: id }),
      },
      async (ctx) =>
        ctx.json(
          await asAgent(ctx, ctx.query.organizationId, (service, access) =>
            service.listConversations(access, ctx.query),
          ),
        ),
    ),

    sendHelpdeskMessage: createAuthEndpoint(
      "/helpdesk/message/send",
      {
        method: "POST",
        use: session,
        metadata,
        body: z.object({
          ...tenant,
          conversationId: id,
          body,
          visibility: z.enum(MESSAGE_VISIBILITIES).optional(),
          idempotencyKey: idempotencyKey.optional(),
        }),
      },
      async (ctx) =>
        ctx.json(
          await asAgent(ctx, ctx.body.organizationId, (service, access) =>
            service.sendMessage(access, ctx.body),
          ),
        ),
    ),

    listHelpdeskMessages: createAuthEndpoint(
      "/helpdesk/message/list",
      {
        method: "GET",
        use: session,
        metadata,
        query: z.object({ ...tenant, ...page, conversationId: id, order: order.default("asc") }),
      },
      async (ctx) =>
        ctx.json(
          await asAgent(ctx, ctx.query.organizationId, (service, access) =>
            service.listMessages(access, ctx.query),
          ),
        ),
    ),

    createHelpdeskContact: createAuthEndpoint(
      "/helpdesk/contact/create",
      {
        method: "POST",
        use: session,
        metadata,
        body: z.object({ ...tenant, email, name: name.optional() }),
      },
      async (ctx) =>
        ctx.json(
          await asAgent(ctx, ctx.body.organizationId, (service, access) =>
            service.createContact(access, ctx.body),
          ),
        ),
    ),

    getHelpdeskContact: createAuthEndpoint(
      "/helpdesk/contact/get",
      { method: "GET", use: session, metadata, query: z.object({ ...tenant, contactId: id }) },
      async (ctx) =>
        ctx.json(
          await asAgent(ctx, ctx.query.organizationId, (service, access) =>
            service.getContact(access, ctx.query.contactId),
          ),
        ),
    ),

    listHelpdeskContacts: createAuthEndpoint(
      "/helpdesk/contact/list",
      {
        method: "GET",
        use: session,
        metadata,
        query: z.object({ ...tenant, ...page, email: email.optional() }).prefault({}),
      },
      async (ctx) =>
        ctx.json(
          await asAgent(ctx, ctx.query.organizationId, (service, access) => {
            const { limit, cursor, email } = ctx.query;
            return service.listContacts(access, { limit, cursor, email });
          }),
        ),
    ),

    listHelpdeskDeadEvents: createAuthEndpoint(
      "/helpdesk/event/list-dead",
      {
        method: "GET",
        use: session,
        metadata,
        query: z.object({ ...tenant, ...page }).prefault({}),
      },
      async (ctx) =>
        ctx.json(
          await asAgent(ctx, ctx.query.organizationId, async (service, access) =>
            mapPage(await service.listDeadEvents(access, ctx.query), toDeadEvent),
          ),
        ),
    ),

    retryHelpdeskEvent: createAuthEndpoint(
      "/helpdesk/event/retry",
      { method: "POST", use: session, metadata, body: z.object({ ...tenant, eventId: id }) },
      async (ctx) =>
        ctx.json(
          await asAgent(ctx, ctx.body.organizationId, async (service, access) => {
            await service.retryEvent(access, ctx.body.eventId);
            return { success: true };
          }),
        ),
    ),

    // ---- Customers: a ticket access token, or a session without a helpdesk role ----

    createHelpdeskCustomerTicket: createAuthEndpoint(
      "/helpdesk/customer/ticket/create",
      {
        method: "POST",
        metadata,
        body: z.object({
          ...tenant,
          subject,
          body,
          /** Required for visitors; ignored for signed-in users. */
          email: email.optional(),
          name: name.optional(),
        }),
      },
      async (ctx) =>
        ctx.json(
          await respond(ctx, async (runtime) => {
            const { access, contact, anonymous } = await submitterAccess(runtime, ctx, ctx.body);
            const created = await runtime.service.createTicket(access, {
              contactId: contact.id,
              subject: ctx.body.subject,
              body: ctx.body.body,
              issueAccessToken: anonymous,
            });
            return {
              ticket: toCustomerTicket(created.ticket),
              conversation: toCustomerConversation(created.conversation),
              /** Only for visitors. Shown once; store it to let them return to the ticket. */
              accessToken: created.accessToken,
            };
          }),
        ),
    ),

    getHelpdeskCustomerTicket: createAuthEndpoint(
      "/helpdesk/customer/ticket/get",
      { method: "GET", metadata, query: z.object({ ...tenant, ticketId: id }) },
      async (ctx) =>
        ctx.json(
          await asCustomer(ctx, ctx.query.organizationId, async (service, access) =>
            toCustomerTicket(await service.getTicket(access, ctx.query.ticketId)),
          ),
        ),
    ),

    listHelpdeskCustomerTickets: createAuthEndpoint(
      "/helpdesk/customer/ticket/list",
      { method: "GET", metadata, query: z.object({ ...tenant, ...page }).prefault({}) },
      async (ctx) =>
        ctx.json(
          await asCustomer(ctx, ctx.query.organizationId, async (service, access) => {
            const { limit, cursor } = ctx.query;
            const query = { limit, cursor, sortBy: "createdAt", order: "desc" } as const;
            return mapPage(await service.listTickets(access, query), toCustomerTicket);
          }),
        ),
    ),

    listHelpdeskCustomerConversations: createAuthEndpoint(
      "/helpdesk/customer/conversation/list",
      { method: "GET", metadata, query: z.object({ ...tenant, ...page, ticketId: id }) },
      async (ctx) =>
        ctx.json(
          await asCustomer(ctx, ctx.query.organizationId, async (service, access) =>
            mapPage(await service.listConversations(access, ctx.query), toCustomerConversation),
          ),
        ),
    ),

    sendHelpdeskCustomerMessage: createAuthEndpoint(
      "/helpdesk/customer/message/send",
      {
        method: "POST",
        metadata,
        body: z.object({
          ...tenant,
          conversationId: id,
          body,
          idempotencyKey: idempotencyKey.optional(),
        }),
      },
      async (ctx) =>
        ctx.json(
          await asCustomer(ctx, ctx.body.organizationId, async (service, access) => {
            const { message, ticket } = await service.sendMessage(access, ctx.body);
            return { message: toCustomerMessage(message), ticket: toCustomerTicket(ticket) };
          }),
        ),
    ),

    listHelpdeskCustomerMessages: createAuthEndpoint(
      "/helpdesk/customer/message/list",
      {
        method: "GET",
        metadata,
        query: z.object({ ...tenant, ...page, conversationId: id, order: order.default("asc") }),
      },
      async (ctx) =>
        ctx.json(
          await asCustomer(ctx, ctx.query.organizationId, async (service, access) =>
            mapPage(await service.listMessages(access, ctx.query), toCustomerMessage),
          ),
        ),
    ),

    // ---- Server only: no HTTP route. The calling code is trusted. ----

    /** Files a ticket for an email address, for example from an inbound mail webhook. */
    ingestHelpdeskTicket: createAuthEndpoint.serverOnly(
      {
        method: "POST",
        body: z.object({
          ...tenant,
          email,
          name: name.optional(),
          subject,
          body,
          channel: channel.optional(),
          priority: priority.optional(),
          /** For example the mail's `Message-ID`. */
          idempotencyKey: idempotencyKey.optional(),
          issueAccessToken: z.boolean().optional(),
        }),
      },
      async (ctx) =>
        ctx.json(
          await respond(ctx, async (runtime) => {
            const { organizationId, email, name, ...input } = ctx.body;
            const scope = await publicScope(runtime, organizationId);
            const { contact } = await runtime.repository.contacts.findOrCreate(
              scope,
              await emailContact({ email, name }),
            );
            return runtime.service.createTicket(
              { scope, actor: { type: "customer", contactId: contact.id } },
              { ...input, contactId: contact.id },
            );
          }),
        ),
    ),

    /** Adds the customer's message to a ticket. The caller must have matched the sender. */
    ingestHelpdeskMessage: createAuthEndpoint.serverOnly(
      {
        method: "POST",
        body: z.object({
          ...tenant,
          conversationId: id,
          body,
          idempotencyKey: idempotencyKey.optional(),
        }),
      },
      async (ctx) =>
        ctx.json(
          await respond(ctx, async (runtime) => {
            const { organizationId, ...input } = ctx.body;
            const scope = await publicScope(runtime, organizationId);
            const conversation = await runtime.repository.conversations.findById(
              scope,
              input.conversationId,
            );
            if (!conversation) throw new HelpdeskError("CONVERSATION_NOT_FOUND");
            return runtime.service.sendMessage(
              { scope, actor: { type: "customer", contactId: conversation.contactId } },
              input,
            );
          }),
        ),
    ),

    /** Issues a token for a link in a notification. Earlier tokens stay valid. */
    issueHelpdeskAccessToken: createAuthEndpoint.serverOnly(
      { method: "POST", body: z.object({ ...tenant, ticketId: id }) },
      async (ctx) =>
        ctx.json(
          await respond(ctx, async (runtime) => {
            const scope = await publicScope(runtime, ctx.body.organizationId);
            return {
              accessToken: await runtime.service.issueAccessToken(scope, ctx.body.ticketId),
            };
          }),
        ),
    ),

    /** Invalidates every access token of a ticket. */
    revokeHelpdeskAccessTokens: createAuthEndpoint.serverOnly(
      { method: "POST", body: z.object({ ...tenant, ticketId: id }) },
      async (ctx) =>
        ctx.json(
          await respond(ctx, async (runtime) => {
            const scope = await publicScope(runtime, ctx.body.organizationId);
            await runtime.service.revokeAccessTokens(scope, ctx.body.ticketId);
            return { success: true };
          }),
        ),
    ),

    /** Delivers due outbox events of every tenant. Call it from a cron job. */
    sweepHelpdeskOutbox: createAuthEndpoint.serverOnly(
      {
        method: "POST",
        body: z.object({ limit: z.number().int().min(1).max(1000).default(100) }).prefault({}),
      },
      async (ctx) =>
        ctx.json(await respond(ctx, ({ dispatcher }) => dispatcher.sweep(ctx.body.limit))),
    ),

    /** Permanently deletes an organization's helpdesk. Call it after deleting the organization. */
    purgeHelpdeskOrganization: createAuthEndpoint.serverOnly(
      { method: "POST", body: z.object({ organizationId: id }) },
      async (ctx) =>
        ctx.json(
          await respond(ctx, async ({ repository }) => {
            const scope = { type: "organization", id: ctx.body.organizationId } as const;
            await repository.transaction((tx) => tx.purge(scope));
            return { success: true };
          }),
        ),
    ),
  };
}

/**
 * Runs an operation and turns domain errors into Better Auth errors. Everything else
 * becomes an opaque 500.
 */
const createRespond =
  (runtimeFor: (context: AuthContext) => HelpdeskRuntime) =>
  async <T>(
    { context, body, query }: { context: AuthContext; body?: unknown; query?: unknown },
    run: (runtime: HelpdeskRuntime) => Promise<T>,
  ): Promise<T> => {
    // Our own transaction could not join the host's: SQLite would wait for itself forever, and
    // elsewhere the ticket would survive the host's rollback.
    // A different adapter that can still open transactions belongs to another auth instance.
    const current = await getCurrentAdapter(context.adapter);
    if (
      current !== context.adapter &&
      typeof current.options?.adapterConfig.transaction !== "function"
    ) {
      throw new Error(
        "[helpdesk] Called inside a Better Auth transaction. Use an `after` database hook.",
      );
    }
    const runtime = runtimeFor(context);
    try {
      return await run(runtime);
    } catch (error) {
      if (error instanceof HelpdeskError) {
        throw APIError.from(error.status, { code: error.code, message: error.message });
      }
      // PostgreSQL throws on a malformed id. Logged in case it was something else.
      const odd = Object.entries(body ?? query ?? {}).some(
        ([field, value]) => field.endsWith("Id") && value && !runtime.ids.test(value),
      );
      if (error instanceof APIError || !odd) throw error;
      runtime.logError("Malformed id", error);
      throw APIError.from("BAD_REQUEST", { code: "VALIDATION_ERROR", message: "Invalid id" });
    }
  };

type Defined<T> = { [K in keyof T]: Exclude<T[K], undefined> };
const definedOnly = <T extends object>(value: T) =>
  Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as Defined<T>;

const mapPage = <T, U>(page: Page<T>, map: (item: T) => U): Page<U> => ({
  items: page.items.map(map),
  nextCursor: page.nextCursor,
});

// What customers may see. Allow-lists, so a new domain field stays private by default.

/** Without `updatedAt`, which would reveal when an internal note was written. */
const toCustomerTicket = ({ id, subject, status, createdAt, closedAt }: Ticket) => ({
  id,
  subject,
  status,
  createdAt,
  closedAt,
});
const toCustomerConversation = ({ id, ticketId, channel, createdAt }: Conversation) => ({
  id,
  ticketId,
  channel,
  createdAt,
});
const toCustomerMessage = ({ id, conversationId, authorType, body, createdAt }: Message) => ({
  id,
  conversationId,
  authorType,
  body,
  createdAt,
});

/** Leaves out the stored error text, which may contain secrets from the host's hook. */
const toDeadEvent = ({ event, attempts }: OutboxRecord) => ({
  id: event.id,
  type: event.type,
  occurredAt: event.occurredAt,
  attempts,
});
