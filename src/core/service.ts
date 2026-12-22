import type { Dispatcher } from "../events/dispatcher.js";
import type { NewHelpdeskEvent } from "../events/events.js";
import type { HelpdeskBeforeHooks, TicketPatch } from "../events/hooks.js";
import type { HelpdeskRepository, MessageQuery, TicketQuery } from "../repositories/contract.js";
import { randomToken, sha256 } from "../shared/crypto.js";
import { HelpdeskError } from "./errors.js";
import type { HelpdeskPermission } from "./permissions.js";
import { type HelpdeskScope, toScopeKey } from "./scope.js";
import type {
  Contact,
  Conversation,
  HelpdeskAccess,
  HelpdeskActor,
  Message,
  MessageVisibility,
  Page,
  PageRequest,
  Ticket,
  TicketPriority,
  TicketStatus,
} from "./types.js";

/** Answers questions about Better Auth users and teams for the domain. */
export interface AgentDirectory {
  isAgent(scope: HelpdeskScope, userId: string): Promise<boolean>;
  teamExists(scope: HelpdeskScope, teamId: string): Promise<boolean>;
}

interface ServiceDeps {
  repository: HelpdeskRepository;
  dispatcher: Dispatcher;
  hooks: HelpdeskBeforeHooks;
  directory: AgentDirectory;
  accessTokenTtlSeconds: number;
  /** Recognizes the auth library's own error, which a before hook may throw to reject. */
  isAuthError: (error: unknown) => boolean;
  logError: (message: string, error: unknown) => void;
}

export interface CreateTicketInput {
  contactId: string;
  subject: string;
  body: string;
  priority?: TicketPriority | undefined;
  channel?: string | undefined;
  idempotencyKey?: string | undefined;
  /** Also return a token that opens this ticket for its customer. */
  issueAccessToken?: boolean | undefined;
}

export interface CreatedTicket {
  ticket: Ticket;
  conversation: Conversation;
  accessToken: string | null;
}

export type HelpdeskService = ReturnType<typeof createHelpdeskService>;

/**
 * The domain. Knows nothing about HTTP or Better Auth. Every operation takes the
 * resolved access and enforces it here, so no caller can skip authorization.
 */
export function createHelpdeskService(deps: ServiceDeps) {
  const { repository, dispatcher, hooks, directory } = deps;

  /** Runs writes and their outbox events in one transaction, then delivers the events. */
  async function commit<T>(
    access: HelpdeskAccess,
    now: Date,
    work: (tx: HelpdeskRepository, emit: (event: NewHelpdeskEvent) => void) => Promise<T>,
  ): Promise<T> {
    const { result, records } = await repository.transaction(async (tx) => {
      // Created inside: an adapter may run this callback again after a transient abort.
      const events: NewHelpdeskEvent[] = [];
      const result = await work(tx, (event) => events.push(event));
      return { result, records: await dispatcher.record(tx, access, events, now) };
    });
    await dispatcher.afterCommit(records);
    return result;
  }

  async function runBefore(run: () => void | Promise<void> | undefined): Promise<void> {
    try {
      await run();
    } catch (error) {
      if (error instanceof HelpdeskError || deps.isAuthError(error)) throw error;
      deps.logError("A before hook failed", error);
      throw new HelpdeskError("HOOK_FAILED", undefined, { cause: error });
    }
  }

  /** Replays the first result of an idempotent write, including when two requests race. */
  async function idempotent<T>(
    key: string | undefined,
    replay: () => Promise<T | null>,
    run: () => Promise<T>,
  ): Promise<T> {
    if (key === undefined) return run();
    const previous = await replay();
    if (previous) return previous;
    try {
      return await run();
    } catch (error) {
      // Any error: the winner may have been followed by a change that now rejects this one.
      const winner = await replay();
      if (winner) return winner;
      throw error;
    }
  }

  /** Whatever answers with a ticket, or with something read from one, needs `ticket:read`. */
  async function loadTicket(
    { scope, actor }: HelpdeskAccess,
    ticketId: string,
    permission: HelpdeskPermission,
  ): Promise<Ticket> {
    if (actor.type === "agent") assertPermission(actor, permission);
    const ticket = await repository.tickets.findById(scope, ticketId);
    if (!ticket || !ownsTicket(actor, ticket)) throw new HelpdeskError("TICKET_NOT_FOUND");
    return ticket;
  }

  async function loadConversation(
    access: HelpdeskAccess,
    conversationId: string,
    permission: HelpdeskPermission,
  ): Promise<{ conversation: Conversation; ticket: Ticket }> {
    if (access.actor.type === "agent") assertPermission(access.actor, permission);
    const conversation = await repository.conversations.findById(access.scope, conversationId);
    const ticket =
      conversation?.ticketId &&
      (await repository.tickets.findById(access.scope, conversation.ticketId));
    if (!ticket || !ownsTicket(access.actor, ticket)) {
      throw new HelpdeskError("CONVERSATION_NOT_FOUND");
    }
    return { conversation, ticket };
  }

  /**
   * The conversation of a completely stored ticket. A part can only be missing when the
   * adapter has no transactions: the first request is still writing, or it died.
   */
  async function firstConversation(
    scope: HelpdeskScope,
    messageKey: string,
  ): Promise<Conversation | null> {
    for (let tries = 1; ; tries++) {
      const message = await repository.messages.findByDedupeKey(scope, messageKey);
      if (message) return repository.conversations.findById(scope, message.conversationId);
      if (tries === 5) return null;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  async function issueToken(
    store: HelpdeskRepository,
    scope: HelpdeskScope,
    ticket: Ticket,
    now: Date,
  ): Promise<string> {
    const token = randomToken();
    await store.accessTokens.deleteExpired(scope, ticket.id, now);
    await store.accessTokens.create(scope, {
      tokenHash: await sha256(token),
      ticketId: ticket.id,
      contactId: ticket.contactId,
      expiresAt: new Date(now.getTime() + deps.accessTokenTtlSeconds * 1000),
    });
    return token;
  }

  /** The single write path for ticket fields: validates, runs the hook, guards, emits. */
  async function changeTicket(
    access: HelpdeskAccess,
    ticket: Ticket,
    requested: TicketPatch,
    expectedVersion: number | undefined,
  ): Promise<Ticket> {
    const { scope, actor } = access;
    const version = expectedVersion ?? ticket.version;
    if (version !== ticket.version) throw new HelpdeskError("TICKET_CONFLICT");

    const patch: TicketPatch = Object.fromEntries(
      Object.entries(requested).filter(
        ([field, value]) => value !== undefined && value !== ticket[field as keyof TicketPatch],
      ),
    );
    const changed = Object.keys(patch) as (keyof TicketPatch)[];
    if (changed.length === 0) return ticket;

    if (patch.assigneeId && !(await directory.isAgent(scope, patch.assigneeId))) {
      throw new HelpdeskError("INVALID_ASSIGNEE");
    }
    if (patch.teamId && !(await directory.teamExists(scope, patch.teamId))) {
      throw new HelpdeskError("INVALID_TEAM");
    }
    await runBefore(() =>
      hooks.beforeTicketUpdate?.({ scope, actor, ticket, patch: Object.freeze({ ...patch }) }),
    );

    const now = new Date();
    return commit(access, now, async (tx, emit) => {
      const updated = await tx.tickets.update(
        scope,
        ticket.id,
        {
          ...patch,
          ...(patch.status && { closedAt: patch.status === "closed" ? now : null }),
          updatedAt: now,
        },
        { version },
      );
      if (!updated) throw new HelpdeskError("TICKET_CONFLICT");

      const fields = changed.filter((field) => field !== "assigneeId" && field !== "teamId");
      if (fields.length > 0) {
        emit({ type: "ticket.updated", data: { ticketId: ticket.id, changed: fields } });
      }
      if (fields.length < changed.length) {
        emit({
          type: "ticket.assigned",
          data: {
            ticketId: ticket.id,
            assigneeId: updated.assigneeId,
            teamId: updated.teamId,
            previousAssigneeId: ticket.assigneeId,
            previousTeamId: ticket.teamId,
          },
        });
      }
      if (patch.status === "closed") emit({ type: "ticket.closed", data: { ticketId: ticket.id } });
      return updated;
    });
  }

  return {
    async createTicket(access: HelpdeskAccess, input: CreateTicketInput): Promise<CreatedTicket> {
      const { scope, actor } = access;
      if (actor.type === "agent") {
        assertPermission(actor, "ticket:create");
        // A repeated request returns the ticket as it is now.
        assertPermission(actor, "ticket:read");
      }
      // A token opens one ticket. It is not an identity that may create more.
      else if (actor.ticketId || actor.contactId !== input.contactId) {
        throw new HelpdeskError("HELPDESK_FORBIDDEN");
      }
      const { contactId, subject, body, priority = "normal", idempotencyKey } = input;
      const dedupeKey = await toDedupeKey("ticket", access, idempotencyKey);

      return idempotent(
        idempotencyKey,
        async () => {
          const ticket = await repository.tickets.findByDedupeKey(scope, dedupeKey);
          if (!ticket) return null;
          const conversation = await firstConversation(scope, dedupeKey);
          if (!conversation) throw new HelpdeskError("IDEMPOTENCY_CONFLICT");
          return {
            ticket,
            conversation,
            accessToken: input.issueAccessToken
              ? await issueToken(repository, scope, ticket, new Date())
              : null,
          };
        },
        async () => {
          if (!(await repository.contacts.findById(scope, contactId))) {
            throw new HelpdeskError("CONTACT_NOT_FOUND");
          }
          await runBefore(() =>
            hooks.beforeTicketCreate?.({
              scope,
              actor,
              input: Object.freeze({ contactId, subject, body, priority }),
            }),
          );
          const now = new Date();
          return commit(access, now, async (tx, emit) => {
            const ticket = await tx.tickets.create(scope, {
              contactId,
              subject,
              status: "open",
              priority,
              assigneeId: null,
              teamId: null,
              version: 1,
              createdAt: now,
              updatedAt: now,
              closedAt: null,
              dedupeKey,
            });
            const conversation = await tx.conversations.create(scope, {
              ticketId: ticket.id,
              contactId,
              channel: input.channel ?? "api",
              createdAt: now,
            });
            const message = await tx.messages.create(scope, {
              ...authorOf(actor),
              conversationId: conversation.id,
              visibility: "public",
              body,
              createdAt: now,
              // The last row a ticket needs. Finding it proves the ticket is complete.
              dedupeKey,
            });
            const accessToken = input.issueAccessToken
              ? await issueToken(tx, scope, ticket, now)
              : null;
            emit({ type: "ticket.created", data: { ticketId: ticket.id, contactId } });
            emit({
              type: "conversation.created",
              data: { conversationId: conversation.id, ticketId: ticket.id },
            });
            emit(messageEvent(actor, message, ticket.id));
            return { ticket, conversation, accessToken };
          });
        },
      );
    },

    getTicket: (access: HelpdeskAccess, ticketId: string) =>
      loadTicket(access, ticketId, "ticket:read"),

    async listTickets({ scope, actor }: HelpdeskAccess, query: TicketQuery): Promise<Page<Ticket>> {
      if (actor.type === "agent") {
        assertPermission(actor, "ticket:read");
        return repository.tickets.list(scope, query);
      }
      if (actor.ticketId) throw new HelpdeskError("HELPDESK_FORBIDDEN");
      return repository.tickets.list(scope, { ...query, contactId: actor.contactId });
    },

    async updateTicket(
      access: HelpdeskAccess,
      input: Pick<TicketPatch, "subject" | "status" | "priority"> & {
        ticketId: string;
        expectedVersion?: number | undefined;
      },
    ): Promise<Ticket> {
      requireAgent(access.actor, "ticket:update");
      const ticket = await loadTicket(access, input.ticketId, "ticket:read");
      const { subject, status, priority } = input;
      return changeTicket(access, ticket, { subject, status, priority }, input.expectedVersion);
    },

    async assignTicket(
      access: HelpdeskAccess,
      input: {
        ticketId: string;
        assigneeId?: string | null | undefined;
        teamId?: string | null | undefined;
        expectedVersion?: number | undefined;
      },
    ): Promise<Ticket> {
      requireAgent(access.actor, "ticket:assign");
      const ticket = await loadTicket(access, input.ticketId, "ticket:read");
      const { assigneeId, teamId } = input;
      return changeTicket(access, ticket, { assigneeId, teamId }, input.expectedVersion);
    },

    async createConversation(
      access: HelpdeskAccess,
      input: { ticketId: string; channel: string },
    ): Promise<Conversation> {
      requireAgent(access.actor, "conversation:create");
      const ticket = await loadTicket(access, input.ticketId, "ticket:read");
      const now = new Date();
      return commit(access, now, async (tx, emit) => {
        const conversation = await tx.conversations.create(access.scope, {
          ticketId: ticket.id,
          contactId: ticket.contactId,
          channel: input.channel,
          createdAt: now,
        });
        emit({
          type: "conversation.created",
          data: { conversationId: conversation.id, ticketId: ticket.id },
        });
        return conversation;
      });
    },

    async listConversations(
      access: HelpdeskAccess,
      input: PageRequest & { ticketId: string },
    ): Promise<Page<Conversation>> {
      const ticket = await loadTicket(access, input.ticketId, "conversation:read");
      return repository.conversations.listByTicket(access.scope, ticket.id, input);
    },

    async sendMessage(
      access: HelpdeskAccess,
      input: {
        conversationId: string;
        body: string;
        visibility?: MessageVisibility | undefined;
        idempotencyKey?: string | undefined;
      },
    ): Promise<{ message: Message; ticket: Ticket }> {
      const { scope, actor } = access;
      const { body, visibility = "public", idempotencyKey } = input;
      if (actor.type === "customer" && visibility !== "public") {
        throw new HelpdeskError("HELPDESK_FORBIDDEN");
      }
      const { conversation, ticket } = await loadConversation(
        access,
        input.conversationId,
        visibility === "internal" ? "message:create-internal" : "message:create",
      );
      if (actor.type === "agent") assertPermission(actor, "ticket:read");
      const dedupeKey = await toDedupeKey(`message:${conversation.id}`, access, idempotencyKey);

      return idempotent(
        idempotencyKey,
        async () => {
          const message = await repository.messages.findByDedupeKey(scope, dedupeKey);
          return message && { message, ticket };
        },
        async () => {
          // Internal notes may still be added to a closed ticket.
          const isPublic = visibility === "public";
          if (isPublic && ticket.status === "closed") throw new HelpdeskError("TICKET_CLOSED");
          await runBefore(() =>
            hooks.beforeMessageSend?.({
              scope,
              actor,
              ticket,
              input: Object.freeze({ conversationId: conversation.id, body, visibility }),
            }),
          );
          const attempt = async (status: TicketStatus) => {
            const now = new Date();
            const reopens = actor.type === "customer" && status !== "open";
            return commit(access, now, async (tx, emit) => {
              // The ticket first: nothing is written if its status is no longer what we read.
              const updated = await tx.tickets.update(
                scope,
                ticket.id,
                { updatedAt: now, ...(reopens && { status: "open" }) },
                isPublic ? { status } : undefined,
              );
              if (!updated) throw new HelpdeskError("TICKET_CONFLICT");
              const message = await tx.messages.create(scope, {
                ...authorOf(actor),
                conversationId: conversation.id,
                visibility,
                body,
                createdAt: now,
                dedupeKey,
              });
              emit(messageEvent(actor, message, ticket.id));
              if (reopens) {
                emit({
                  type: "ticket.updated",
                  data: { ticketId: ticket.id, changed: ["status"] },
                });
              }
              return { message, ticket: updated };
            });
          };

          let { status } = ticket;
          for (let tries = 1; ; tries++) {
            try {
              return await attempt(status);
            } catch (error) {
              const changed = error instanceof HelpdeskError && error.code === "TICKET_CONFLICT";
              if (!changed || tries === 5) throw error;
              const latest = await repository.tickets.findById(scope, ticket.id);
              if (!latest || latest.status === "closed") throw new HelpdeskError("TICKET_CLOSED");
              status = latest.status;
            }
          }
        },
      );
    },

    async listMessages(
      access: HelpdeskAccess,
      input: Omit<MessageQuery, "visibility">,
    ): Promise<Page<Message>> {
      const { actor, scope } = access;
      const { conversation } = await loadConversation(
        access,
        input.conversationId,
        "conversation:read",
      );
      const internal = actor.type === "agent" && actor.permissions.has("message:read-internal");
      return repository.messages.list(scope, {
        limit: input.limit,
        cursor: input.cursor,
        order: input.order,
        conversationId: conversation.id,
        ...(!internal && { visibility: "public" }),
      });
    },

    async createContact(
      { scope, actor }: HelpdeskAccess,
      input: { email: string; name?: string | undefined },
    ): Promise<{ contact: Contact; created: boolean }> {
      requireAgent(actor, "contact:create");
      // The answer may be an existing contact.
      requireAgent(actor, "contact:read");
      return repository.contacts.findOrCreate(scope, await emailContact(input));
    },

    async getContact({ scope, actor }: HelpdeskAccess, contactId: string): Promise<Contact> {
      requireAgent(actor, "contact:read");
      const contact = await repository.contacts.findById(scope, contactId);
      if (!contact) throw new HelpdeskError("CONTACT_NOT_FOUND");
      return contact;
    },

    async listContacts(
      { scope, actor }: HelpdeskAccess,
      query: PageRequest & { email?: string | undefined },
    ): Promise<Page<Contact>> {
      requireAgent(actor, "contact:read");
      const { email, ...page } = query;
      return repository.contacts.list(scope, {
        ...page,
        ...(email !== undefined && { email: normalizeEmail(email) }),
      });
    },

    async listDeadEvents({ scope, actor }: HelpdeskAccess, page: PageRequest) {
      requireAgent(actor, "helpdesk:admin");
      return repository.outbox.listDead(scope, page);
    },

    async retryEvent({ scope, actor }: HelpdeskAccess, eventId: string): Promise<void> {
      requireAgent(actor, "helpdesk:admin");
      if (!(await repository.outbox.retry(scope, eventId, new Date()))) {
        throw new HelpdeskError("EVENT_NOT_FOUND");
      }
    },

    // Trusted operations: reachable only from server code, which passes a resolved scope.

    async issueAccessToken(scope: HelpdeskScope, ticketId: string): Promise<string> {
      const ticket = await repository.tickets.findById(scope, ticketId);
      if (!ticket) throw new HelpdeskError("TICKET_NOT_FOUND");
      return issueToken(repository, scope, ticket, new Date());
    },

    revokeAccessTokens: (scope: HelpdeskScope, ticketId: string) =>
      repository.accessTokens.deleteByTicket(scope, ticketId),

    /** Resolves a customer's token to access for exactly one ticket. */
    async accessFromToken(token: string): Promise<HelpdeskAccess | null> {
      const record = await repository.accessTokens.findByHash(await sha256(token));
      if (!record || record.expiresAt.getTime() <= Date.now()) return null;
      const { scope, contactId, ticketId } = record;
      return { scope, actor: { type: "customer", contactId, ticketId } };
    },
  };
}

function assertPermission(
  actor: Extract<HelpdeskActor, { type: "agent" }>,
  permission: HelpdeskPermission,
): void {
  if (!actor.permissions.has(permission)) throw new HelpdeskError("HELPDESK_FORBIDDEN");
}

function requireAgent(actor: HelpdeskActor, permission: HelpdeskPermission): void {
  if (actor.type !== "agent") throw new HelpdeskError("HELPDESK_FORBIDDEN");
  assertPermission(actor, permission);
}

/** Agents see every ticket in their scope; customers only their own. */
const ownsTicket = (actor: HelpdeskActor, ticket: Ticket): boolean =>
  actor.type === "agent" ||
  (actor.contactId === ticket.contactId && (!actor.ticketId || actor.ticketId === ticket.id));

const authorOf = (actor: HelpdeskActor) =>
  actor.type === "agent"
    ? ({ authorType: "agent", authorUserId: actor.userId, authorContactId: null } as const)
    : ({ authorType: "contact", authorUserId: null, authorContactId: actor.contactId } as const);

const messageEvent = (
  actor: HelpdeskActor,
  message: Message,
  ticketId: string,
): NewHelpdeskEvent => ({
  type: actor.type === "agent" ? "message.sent" : "message.received",
  data: {
    messageId: message.id,
    conversationId: message.conversationId,
    ticketId,
    visibility: message.visibility,
  },
});

/** Bound to the actor, so one caller's key can never surface another caller's record. */
async function toDedupeKey(
  operation: string,
  { scope, actor }: HelpdeskAccess,
  key: string | undefined,
): Promise<string> {
  if (key === undefined) return crypto.randomUUID();
  const actorId = actor.type === "agent" ? actor.userId : actor.contactId;
  return sha256(JSON.stringify([toScopeKey(scope), operation, actor.type, actorId, key]));
}

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

/** A contact known only by an address somebody typed. Never linked to a user. */
export async function emailContact(input: { email: string; name?: string | undefined }) {
  const email = normalizeEmail(input.email);
  return {
    // Hashed, because an address can be longer than an indexed MySQL column.
    identityKey: `email:${await sha256(email)}`,
    email,
    emailVerified: false,
    name: input.name ?? null,
    userId: null,
    createdAt: new Date(),
  };
}
