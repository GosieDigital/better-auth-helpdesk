import type { HelpdeskScope } from "../core/scope.js";
import type { MessageVisibility, Ticket } from "../core/types.js";

/** Events carry identifiers, not content, so message bodies never enter the outbox. */
export interface HelpdeskEventData {
  "ticket.created": { ticketId: string; contactId: string };
  "ticket.updated": { ticketId: string; changed: (keyof Ticket)[] };
  "ticket.assigned": {
    ticketId: string;
    assigneeId: string | null;
    teamId: string | null;
    previousAssigneeId: string | null;
    previousTeamId: string | null;
  };
  "ticket.closed": { ticketId: string };
  "conversation.created": { conversationId: string; ticketId: string };
  "contact.updated": { contactId: string; changed: ("email" | "name")[] };
  /** The tickets of the source belong to the target now. */
  "contact.merged": { sourceId: string; targetId: string };
  "contact.deleted": { contactId: string; mode: ContactDeletionMode };
  /** Somebody read the first page of an export. */
  "contact.exported": { contactId: string };
  /** An agent wrote a message. Check `visibility` before notifying a customer. */
  "message.sent": MessageEventData;
  /** A customer wrote a message. */
  "message.received": MessageEventData;
}

/** Merged by an agent, or by a customer who proved to own the address. */
export type ContactDeletionMode = "anonymize" | "erase";

export interface MessageEventData {
  messageId: string;
  conversationId: string;
  ticketId: string;
  visibility: MessageVisibility;
}

export type HelpdeskEventType = keyof HelpdeskEventData;
export type HelpdeskEventActor = { type: "agent" | "customer"; id: string };

export type NewHelpdeskEvent<T extends HelpdeskEventType = HelpdeskEventType> = {
  [K in T]: { type: K; data: HelpdeskEventData[K] };
}[T];

export type HelpdeskEvent<T extends HelpdeskEventType = HelpdeskEventType> = {
  [K in T]: {
    /** Stable across redeliveries. Use it to deduplicate. */
    id: string;
    type: K;
    scope: HelpdeskScope;
    actor: HelpdeskEventActor;
    occurredAt: Date;
    data: HelpdeskEventData[K];
  };
}[T];
