import type { NewHelpdeskEvent } from "../events/events.js";
import type { TicketPatch } from "../events/hooks.js";
import type { HelpdeskRepository, MessageQuery, TicketQuery } from "../repositories/contract.js";
import { randomToken, sha256 } from "../shared/crypto.js";
import { createContactOperations, emailIdentityKey, normalizeEmail } from "./contacts.js";
import { HelpdeskError } from "./errors.js";
import {
  createOperations,
  requireAgent,
  requireTicketAccess,
  type ServiceDeps,
} from "./operations.js";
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
  TicketView,
} from "./types.js";
import { canSeeTicket, visibilityGuard, withinView } from "./visibility.js";

export interface CreateTicketInput {
  contactId: string;
  subject: string;
  body: string;
  priority?: TicketPriority | undefined;
  channel?: string | undefined;
  idempotencyKey?: string | undefined;
  /**
   * The address of a mail or a visitor. The ticket is only filed while the contact has it. An
   * idempotency key then belongs to this address, whoever its contact is by now.
   */
  sender?: string | undefined;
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
  const { repository, hooks, directory } = deps;
  const operations = createOperations(deps);
  const { commit, runBefore, visibleTicket, retryOnConflict } = operations;
  const contacts = createContactOperations(deps, operations);

  /** Replays the first result of an idempotent write, including when two requests race. */
  async function idempotent<T>(
    actor: HelpdeskActor,
    key: string | undefined,
    replay: () => Promise<T | null>,
    run: () => Promise<T>,
  ): Promise<T> {
    if (key === undefined) return run();
    const again = async () => {
      const found = await replay();
      const { authorUserId } = authorOf(actor);
      // Another request has stored it. This one only reads, and a deleted user reads nothing.
      if (found && authorUserId && !(await directory.userId(authorUserId))) {
        throw new HelpdeskError("HELPDESK_UNAUTHORIZED");
      }
      return found;
    };
    const previous = await again();
    if (previous) return previous;
    try {
      return await run();
    } catch (error) {
      // Any error: the winner may have been followed by a change that now rejects this one.
      const winner = await again();
      if (winner) return winner;
      throw error;
    }
  }

  async function loadTicket(
    access: HelpdeskAccess,
    ticketId: string,
    permission?: HelpdeskPermission,
  ): Promise<Ticket> {
    requireTicketAccess(access.actor, permission);
    return visibleTicket(access, ticketId, "TICKET_NOT_FOUND");
  }

  async function loadConversation(
    access: HelpdeskAccess,
    conversationId: string,
    permission: HelpdeskPermission,
  ): Promise<{ conversation: Conversation; ticket: Ticket }> {
    requireTicketAccess(access.actor, permission);
    const conversation = await repository.conversations.findById(access.scope, conversationId);
    const missing = "CONVERSATION_NOT_FOUND";
    if (!conversation) throw new HelpdeskError(missing);
    return { conversation, ticket: await visibleTicket(access, conversation.ticketId, missing) };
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

  /**
   * The address that whoever the contact belongs to has now, or null if nobody can tell. An
   * account is read each time: it does not matter who changes it, and whether we hear of it.
   */
  async function currentAddress(
    scope: HelpdeskScope,
    contact: Contact,
  ): Promise<Pick<Contact, "email" | "emailVerified"> | null> {
    if (contact.userId) {
      const account = await deps.findAccount(contact.userId);
      return (
        account && {
          email: normalizeEmail(account.email),
          emailVerified: account.emailVerified,
        }
      );
    }
    // A visitor is who has this address. The contact of an account that was deleted keeps its own
    // identity: the account may have left the address before, and there is nobody to ask any more.
    const identityKey = await emailIdentityKey(contact.email);
    const visitor = await repository.contacts.findByIdentityKey(scope, identityKey);
    return visitor?.id === contact.id ? contact : null;
  }

  /** What the token opens. Null once its contact has another address than it was issued for. */
  async function accessFromHash(tokenHash: string): Promise<HelpdeskAccess | null> {
    const record = await repository.accessTokens.findByHash(tokenHash);
    if (!record || record.expiresAt.getTime() <= Date.now()) return null;
    const { scope, contactId, ticketId } = record;
    const contact = await repository.contacts.findById(scope, contactId);
    if (!contact || contact.deletedAt) return null;
    if ((await currentAddress(scope, contact))?.email !== contact.email) return null;
    // The contact may have got its new address since we found the token, and then the two agree.
    // Whoever changes the address deletes the tokens before and after that.
    if (!(await repository.accessTokens.findByHash(tokenHash))) return null;
    return { scope, actor: { type: "customer", contactId, ticketId }, tokenHash };
  }

  /** A hook may have been slow, and the token may have ended since it opened the ticket. */
  async function requireLiveToken(access: HelpdeskAccess, ticketId: string): Promise<void> {
    if (!access.tokenHash || (await accessFromHash(access.tokenHash))) return;
    // By a merge or deletion: the same answer as for any ticket that is not theirs.
    await visibleTicket(access, ticketId, "CONVERSATION_NOT_FOUND");
    throw new HelpdeskError("HELPDESK_UNAUTHORIZED");
  }

  /**
   * Gives a contact what its account has now. Null if somebody else changed the contact since it
   * was read. A new address ends the tokens: they were sent to the old one.
   */
  function followAccount(
    scope: HelpdeskScope,
    { id, version, email }: Contact,
    current: Partial<Pick<Contact, "email" | "emailVerified" | "name">>,
  ): Promise<Contact | null> {
    return repository.transaction(async (tx) => {
      const moved = current.email !== email;
      if (moved) {
        // Before the address: without transactions, a failure in between would make them valid
        // again. And under a lock: if somebody else is faster, their new tokens must stay.
        if (!(await tx.contacts.lock(scope, id, { version }))) return null;
        await tx.accessTokens.deleteByContact(scope, id);
      }
      const updated = await tx.contacts.update(scope, id, current, { version });
      // Without transactions the lock holds nobody up, so one for the old address may have been
      // stored in between.
      if (updated && moved) await tx.accessTokens.deleteByContact(scope, id);
      return updated;
    });
  }

  /** Takes over a new address of the account. False if nobody can tell which one is right. */
  async function followAddress(scope: HelpdeskScope, contact: Contact): Promise<boolean> {
    for (let latest: Contact | null = contact, tries = 1; latest && tries <= 5; tries++) {
      const current = await currentAddress(scope, latest);
      if (!current) return false;
      const { email, emailVerified } = current;
      if (email === latest.email) return true;
      // Then compare again: the account may have changed back before we wrote, or somebody else
      // changed the contact, perhaps to an address that is old by now as well.
      latest =
        (await followAccount(scope, latest, { email, emailVerified })) ??
        (await repository.contacts.findById(scope, contact.id));
    }
    return false;
  }

  /** Locks the contact: a token must not appear after its contact's tokens were deleted. */
  async function issueToken(
    tx: HelpdeskRepository,
    scope: HelpdeskScope,
    ticket: Ticket,
    now: Date,
  ): Promise<string> {
    if (!(await tx.contacts.lock(scope, ticket.contactId))) {
      throw new HelpdeskError("CONTACT_NOT_FOUND");
    }
    return storeToken(tx, scope, ticket, now);
  }

  async function storeToken(
    tx: HelpdeskRepository,
    scope: HelpdeskScope,
    ticket: Ticket,
    now: Date,
  ): Promise<string> {
    const token = randomToken();
    await tx.accessTokens.deleteExpired(scope, ticket.id, now);
    await tx.accessTokens.create(scope, {
      tokenHash: await sha256(token),
      ticketId: ticket.id,
      contactId: ticket.contactId,
      expiresAt: new Date(now.getTime() + deps.accessTokenTtlSeconds * 1000),
    });
    return token;
  }

  /** Answers a repeated request that filed this ticket. */
  async function replayTicket(
    scope: HelpdeskScope,
    ticket: Ticket,
    dedupeKey: string,
    { issueAccessToken, sender }: Pick<CreateTicketInput, "issueAccessToken" | "sender">,
  ): Promise<CreatedTicket> {
    const conversation = await firstConversation(scope, dedupeKey);
    if (!conversation) throw new HelpdeskError("IDEMPOTENCY_CONFLICT");
    return {
      ticket,
      conversation,
      accessToken: issueAccessToken
        ? await repository.transaction(async (tx) => {
            if (sender === undefined) return issueToken(tx, scope, ticket, new Date());
            // The ticket may belong to somebody else by now, or to a new address, and the token
            // would go to the old one. Locked, so that it stays true until we commit.
            const identityKey = await emailIdentityKey(sender);
            const theirs = await tx.contacts.lock(scope, ticket.contactId, { identityKey });
            return theirs && storeToken(tx, scope, ticket, new Date());
          })
        : null,
    };
  }

  /** Runs `work` with the next number, for whatever takes one as its last lock. */
  async function withCounter<T>(scope: HelpdeskScope, work: () => Promise<T | null>): Promise<T> {
    const result = await work();
    if (result !== null) return result;
    // The first ticket of a scope. Outside of the transaction, because others may be first too.
    await repository.counters.ensure(scope);
    const second = await work();
    if (second === null) throw new Error("[helpdesk] The ticket counter could not be created");
    return second;
  }

  /** The single write path for ticket fields: validates, runs the hook, guards, emits. */
  async function changeTicket(
    access: HelpdeskAccess,
    ticket: Ticket,
    { ...requested }: TicketPatch,
    expectedVersion: number | undefined,
  ): Promise<Ticket> {
    const { scope, actor } = access;
    const version = expectedVersion ?? ticket.version;
    if (version !== ticket.version) throw new HelpdeskError("TICKET_CONFLICT");
    if (requested.assigneeId && requested.assigneeId !== ticket.assigneeId) {
      requested.assigneeId = await directory.userId(requested.assigneeId);
      if (!requested.assigneeId) throw new HelpdeskError("INVALID_ASSIGNEE");
    }
    if (requested.teamId && requested.teamId !== ticket.teamId) {
      requested.teamId = await directory.teamId(scope, requested.teamId);
      if (!requested.teamId) throw new HelpdeskError("INVALID_TEAM");
    }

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
    await runBefore(() =>
      hooks.beforeTicketUpdate?.({ scope, actor, ticket, patch: Object.freeze({ ...patch }) }),
    );

    const now = new Date();
    const write = commit(access, now, async (tx, emit) => {
      const updated = await tx.tickets.update(
        scope,
        ticket.id,
        {
          ...patch,
          ...(patch.status && { closedAt: patch.status === "closed" ? now : null }),
          updatedAt: now,
        },
        // The version alone is not enough: forgetting a user changes who may see the ticket without
        // a new one, and so may a script of the host.
        { ...visibilityGuard(actor, ticket), version },
      );
      if (!updated) return conflict();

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
    return checkAssignee(patch.assigneeId, write);
  }

  /**
   * For a write that names its author, who may have been deleted meanwhile. What is stored is
   * stored: from there on this never rejects, and only cleans up.
   */
  async function forgetAuthor<T extends { ticket: Ticket; message?: Message }>(
    actor: HelpdeskActor,
    write: Promise<T>,
  ): Promise<T> {
    const { authorUserId: id } = authorOf(actor);
    if (!id) return write;
    const result = await write.catch((error: unknown) => ({ error }));
    let gone = false;
    try {
      gone = !(await directory.userId(id));
      // After an error too: the database may have stored it, and only its answer was lost.
      if (gone) await repository.forgetUser(id);
    } catch (error) {
      deps.logError("Could not look for the author of a ticket or message", error);
    }
    // A foreign key refuses an author who is gone.
    if ("error" in result) throw gone ? new HelpdeskError("HELPDESK_UNAUTHORIZED") : result.error;
    if (!gone) return result;
    const { message, ticket } = result;
    return {
      ...result,
      ...(message && { message: { ...message, authorUserId: null } }),
      ticket: ticket.assigneeId === id ? { ...ticket, assigneeId: null } : ticket,
    };
  }

  /**
   * For a write that assigns. The user may have been deleted since we asked. With a foreign key the
   * write fails then; without one it leaves an id behind that nobody removes any more.
   */
  async function checkAssignee<T extends object>(
    assigneeId: string | null | undefined,
    write: Promise<T>,
  ): Promise<T> {
    if (!assigneeId) return write;
    const result = await write.catch((error: unknown) => ({ error }));
    if (!(await directory.userId(assigneeId))) {
      await repository.forgetUser(assigneeId);
      throw new HelpdeskError("INVALID_ASSIGNEE");
    }
    if ("error" in result) throw result.error;
    return result;
  }

  return {
    ...contacts,

    async createTicket(access: HelpdeskAccess, input: CreateTicketInput): Promise<CreatedTicket> {
      const { scope, actor } = access;
      let assigneeId: string | null = null;
      if (actor.type === "agent") {
        requireTicketAccess(actor, "ticket:create");
        const { permissions, userId } = actor;
        if (!permissions.has("ticket:read")) {
          // Theirs from the start, or they could not see what they have just filed.
          if (permissions.has("ticket:read-assigned")) assigneeId = userId;
          else requireAgent(actor, "ticket:read-unassigned");
        }
      }
      // A token opens one ticket. It is not an identity that may create more.
      else if (actor.ticketId || actor.contactId !== input.contactId) {
        throw new HelpdeskError("HELPDESK_FORBIDDEN");
      }
      const { subject, body, priority = "normal", idempotencyKey, sender } = input;
      const keyOfActor = await toDedupeKey("ticket", access, idempotencyKey);
      const dedupeKey =
        sender === undefined || idempotencyKey === undefined
          ? keyOfActor
          : await toSenderKey(scope, sender, idempotencyKey);

      const filed = idempotent(
        actor,
        idempotencyKey,
        async () => {
          // 0.0.2 used the key of the contact for mail too.
          for (const key of new Set([dedupeKey, keyOfActor])) {
            const ticket = await repository.tickets.findByDedupeKey(scope, key);
            if (!ticket) continue;
            // It may have been given to somebody else since.
            if (!canSeeTicket(actor, ticket)) throw new HelpdeskError("TICKET_NOT_FOUND");
            return replayTicket(scope, ticket, key, input);
          }
          return null;
        },
        async () => {
          const contact = await repository.contacts.findById(scope, input.contactId);
          const known =
            // Whoever reads every ticket could always file one for a contact they name.
            actor.type === "customer" ||
            actor.permissions.has("ticket:read") ||
            (await contacts.canSeeContact(access, input.contactId));
          if (!contact || contact.mergedIntoId || contact.deletedAt || !known) {
            throw new HelpdeskError("CONTACT_NOT_FOUND");
          }
          const contactId = contact.id;
          await runBefore(() =>
            hooks.beforeTicketCreate?.({
              scope,
              actor,
              input: Object.freeze({ contactId, subject, body, priority }),
            }),
          );
          const now = new Date();
          // Without it, a new address of the contact would get what the old one wrote, and the old
          // one a token for it.
          const guard = sender === undefined ? {} : { identityKey: await emailIdentityKey(sender) };
          const attempt = () =>
            commit(access, now, async (tx, emit) => {
              // A merge or deletion of the contact waits for us, or we for it. Without this lock
              // the ticket could stay behind on a merged contact.
              if (!(await tx.contacts.lock(scope, contactId, guard))) {
                throw new HelpdeskError("CONTACT_NOT_FOUND");
              }
              const number = await tx.counters.next(scope);
              if (number === null) return null;
              const ticket = await tx.tickets.create(scope, {
                number,
                contactId,
                subject,
                status: "open",
                priority,
                assigneeId,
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
                ? await storeToken(tx, scope, ticket, now)
                : null;
              emit({ type: "ticket.created", data: { ticketId: ticket.id, contactId } });
              emit({
                type: "conversation.created",
                data: { conversationId: conversation.id, ticketId: ticket.id },
              });
              if (assigneeId) {
                emit({
                  type: "ticket.assigned",
                  data: {
                    ticketId: ticket.id,
                    assigneeId,
                    teamId: null,
                    previousAssigneeId: null,
                    previousTeamId: null,
                  },
                });
              }
              emit(messageEvent(actor, message, ticket.id));
              return { ticket, conversation, accessToken };
            });
          return withCounter(scope, attempt);
        },
      );
      return forgetAuthor(actor, filed);
    },

    getTicket: (access: HelpdeskAccess, ticketId: string) => loadTicket(access, ticketId),

    async getTicketByNumber(access: HelpdeskAccess, number: number): Promise<Ticket> {
      requireTicketAccess(access.actor);
      const ticket = await repository.tickets.findByNumber(access.scope, number);
      if (!ticket || !canSeeTicket(access.actor, ticket)) {
        throw new HelpdeskError("TICKET_NOT_FOUND");
      }
      return ticket;
    },

    async listTickets(
      { scope, actor }: HelpdeskAccess,
      { view, ...filters }: Omit<TicketQuery, "within"> & { view?: TicketView | undefined },
    ): Promise<Page<Ticket>> {
      if (actor.type === "agent") {
        return repository.tickets.list(scope, { ...filters, ...withinView(actor, view) });
      }
      if (actor.ticketId) throw new HelpdeskError("HELPDESK_FORBIDDEN");
      return repository.tickets.list(scope, { ...filters, contactId: actor.contactId });
    },

    async updateTicket(
      access: HelpdeskAccess,
      input: Pick<TicketPatch, "subject" | "status" | "priority"> & {
        ticketId: string;
        expectedVersion?: number | undefined;
      },
    ): Promise<Ticket> {
      requireAgent(access.actor, "ticket:update");
      const ticket = await loadTicket(access, input.ticketId);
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
      const ticket = await loadTicket(access, input.ticketId);
      const { assigneeId, teamId } = input;
      return changeTicket(access, ticket, { assigneeId, teamId }, input.expectedVersion);
    },

    async createConversation(
      access: HelpdeskAccess,
      input: { ticketId: string; channel: string },
    ): Promise<Conversation> {
      requireAgent(access.actor, "conversation:create");
      const ticket = await loadTicket(access, input.ticketId);
      return retryOnConflict(access, ticket, "TICKET_NOT_FOUND", (current) => {
        const now = new Date();
        return commit(access, now, async (tx, emit) => {
          const { scope, actor } = access;
          const guard = visibilityGuard(actor, current);
          const { id: ticketId, contactId } =
            (await tx.tickets.update(scope, ticket.id, {}, guard)) ?? conflict();
          const { channel } = input;
          const conversation = await tx.conversations.create(scope, {
            ticketId,
            contactId,
            channel,
            createdAt: now,
          });
          emit({
            type: "conversation.created",
            data: { conversationId: conversation.id, ticketId },
          });
          return conversation;
        });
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
      const dedupeKey = await toDedupeKey(
        `message:${conversation.id}`,
        // A customer's key stays the same when their ticket moves to another contact, and is
        // the one that 0.0.2 used.
        actor.type === "customer"
          ? { scope, actor: { type: "customer", contactId: conversation.contactId } }
          : access,
        idempotencyKey,
      );

      const sent = idempotent(
        actor,
        idempotencyKey,
        async () => {
          const message = await repository.messages.findByDedupeKey(scope, dedupeKey);
          if (!message) return null;
          // Read again: this also runs after a failure, and the ticket may have moved since.
          const current = await visibleTicket(access, ticket.id, "CONVERSATION_NOT_FOUND");
          await requireLiveToken(access, ticket.id);
          return { message, ticket: current };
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
          return retryOnConflict(access, ticket, "CONVERSATION_NOT_FOUND", async (current) => {
            const { status } = current;
            if (isPublic && status === "closed") throw new HelpdeskError("TICKET_CLOSED");
            await requireLiveToken(access, ticket.id);
            const now = new Date();
            const reopens = actor.type === "customer" && status !== "open";
            return commit(access, now, async (tx, emit) => {
              // The ticket first: nothing is written if it is no longer what we read, or if the
              // actor would not see it any more.
              const updated = await tx.tickets.update(
                scope,
                ticket.id,
                { updatedAt: now, ...(reopens && { status: "open" }) },
                { ...visibilityGuard(actor, current), ...(isPublic && { status }) },
              );
              if (!updated) return conflict();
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
          });
        },
      );
      return forgetAuthor(actor, sent);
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

    /**
     * The ticket of a mail that arrives again, or null. To be asked before the sender's contact
     * is looked up: it may have been merged, and a repeat must not create another one.
     */
    async findDelivered(
      scope: HelpdeskScope,
      input: Omit<CreateTicketInput, "contactId">,
    ): Promise<CreatedTicket | null> {
      const { sender, idempotencyKey } = input;
      if (sender === undefined || idempotencyKey === undefined) return null;
      const key = await toSenderKey(scope, sender, idempotencyKey);
      const ticket = await repository.tickets.findByDedupeKey(scope, key);
      return ticket && replayTicket(scope, ticket, key, input);
    },

    async issueAccessToken(scope: HelpdeskScope, ticketId: string): Promise<string> {
      const found = await repository.tickets.findById(scope, ticketId);
      const contact = found && (await repository.contacts.findById(scope, found.contactId));
      // A token for an address that the account had before would open nothing.
      if (contact && !(await followAddress(scope, contact))) {
        throw new HelpdeskError("CONTACT_NOT_FOUND");
      }
      return repository.transaction(async (tx) => {
        const ticket = await tx.tickets.findById(scope, ticketId);
        if (!ticket) throw new HelpdeskError("TICKET_NOT_FOUND");
        return issueToken(tx, scope, ticket, new Date());
      });
    },

    /**
     * Numbers tickets that have none, oldest first. Each in its own transaction, so that new
     * tickets do not wait for long. Several callers at once share the work.
     */
    async numberTickets(limit: number): Promise<{ numbered: number; done: boolean }> {
      const found = await repository.tickets.listUnnumbered(limit);
      let numbered = 0;
      for (const { scope, id } of found) {
        try {
          await withCounter(scope, () =>
            repository.transaction(async (tx) => {
              const number = await tx.counters.next(scope);
              if (number === null) return null;
              // Somebody else was faster, or it was deleted. Gives the number back.
              if (!(await tx.tickets.assignNumber(scope, id, number))) return conflict();
              return true;
            }),
          );
          numbered++;
        } catch (error) {
          if (!(error instanceof HelpdeskError && error.code === "TICKET_CONFLICT")) throw error;
        }
      }
      return { numbered, done: found.length < limit };
    },

    revokeAccessTokens: (scope: HelpdeskScope, ticketId: string) =>
      repository.accessTokens.deleteByTicket(scope, ticketId),

    /** Resolves a customer's token to access for exactly one ticket. */
    accessFromToken: async (token: string) => accessFromHash(await sha256(token)),

    followAccount,

    /** Takes a new address over to the user's contacts in every scope, and ends their tokens. */
    async accountChanged(userId: string): Promise<void> {
      for (const { scope, contact } of (await repository.contacts.listByUser?.(userId)) ?? []) {
        await followAddress(scope, contact);
      }
    },
  };
}

function conflict(): never {
  throw new HelpdeskError("TICKET_CONFLICT");
}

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

const toSenderKey = (scope: HelpdeskScope, email: string, key: string) =>
  sha256(JSON.stringify([toScopeKey(scope), "ticket", "sender", email, key]));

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
