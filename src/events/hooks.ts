import type { HelpdeskScope } from "../core/scope.js";
import type {
  Contact,
  HelpdeskActor,
  MessageVisibility,
  Ticket,
  TicketPriority,
} from "../core/types.js";
import type { HelpdeskRepository } from "../repositories/contract.js";
import type { ContactDeletionMode, HelpdeskEvent, HelpdeskEventType } from "./events.js";

type Awaitable<T> = T | Promise<T>;

interface BeforeContext {
  scope: HelpdeskScope;
  actor: HelpdeskActor;
}

export type TicketPatch = Partial<
  Pick<Ticket, "subject" | "status" | "priority" | "assigneeId" | "teamId">
>;

/**
 * Before hooks run after authorization and before the transaction opens. They
 * cannot change the input. Throw `HelpdeskError` (or a Better Auth `APIError`)
 * to reject; any other error aborts the operation as `HOOK_FAILED`.
 */
export interface HelpdeskBeforeHooks {
  beforeTicketCreate?: (
    context: BeforeContext & {
      input: { contactId: string; subject: string; body: string; priority: TicketPriority };
    },
  ) => Awaitable<void>;
  /** Also runs for assignment. `patch` holds only the fields that change. */
  beforeTicketUpdate?: (
    context: BeforeContext & { ticket: Ticket; patch: TicketPatch },
  ) => Awaitable<void>;
  /** Runs for agent and customer messages, but not for a ticket's first message. */
  beforeMessageSend?: (
    context: BeforeContext & {
      ticket: Ticket;
      input: { conversationId: string; body: string; visibility: MessageVisibility };
    },
  ) => Awaitable<void>;
  beforeContactMerge?: (
    context: BeforeContext & { source: Contact; target: Contact },
  ) => Awaitable<void>;
  /**
   * The place to refuse a deletion, for example because of a legal hold. Those that were merged
   * into the contact are deleted with it.
   */
  beforeContactDelete?: (
    context: BeforeContext & {
      contact: Contact;
      mergedContacts: readonly Contact[];
      mode: ContactDeletionMode;
    },
  ) => Awaitable<void>;
}

/**
 * After hooks receive committed events with at-least-once delivery. A throw is
 * isolated from the operation and retried with backoff. Deduplicate on `event.id`.
 */
export type HelpdeskAfterHook<T extends HelpdeskEventType> = (
  event: HelpdeskEvent<T>,
  context: { repository: HelpdeskRepository },
) => Awaitable<void>;

export interface HelpdeskAfterHooks {
  afterTicketCreate?: HelpdeskAfterHook<"ticket.created">;
  afterTicketUpdate?: HelpdeskAfterHook<"ticket.updated">;
  afterTicketAssigned?: HelpdeskAfterHook<"ticket.assigned">;
  afterTicketClosed?: HelpdeskAfterHook<"ticket.closed">;
  afterConversationCreated?: HelpdeskAfterHook<"conversation.created">;
  afterMessageSend?: HelpdeskAfterHook<"message.sent">;
  afterMessageReceived?: HelpdeskAfterHook<"message.received">;
  afterContactUpdate?: HelpdeskAfterHook<"contact.updated">;
  afterContactMerge?: HelpdeskAfterHook<"contact.merged">;
  afterContactDelete?: HelpdeskAfterHook<"contact.deleted">;
  afterContactExport?: HelpdeskAfterHook<"contact.exported">;
}

export interface HelpdeskHooks extends HelpdeskBeforeHooks, HelpdeskAfterHooks {}

export const AFTER_HOOKS = {
  "ticket.created": "afterTicketCreate",
  "ticket.updated": "afterTicketUpdate",
  "ticket.assigned": "afterTicketAssigned",
  "ticket.closed": "afterTicketClosed",
  "conversation.created": "afterConversationCreated",
  "message.sent": "afterMessageSend",
  "message.received": "afterMessageReceived",
  "contact.updated": "afterContactUpdate",
  "contact.merged": "afterContactMerge",
  "contact.deleted": "afterContactDelete",
  "contact.exported": "afterContactExport",
} as const satisfies Record<HelpdeskEventType, keyof HelpdeskAfterHooks>;
