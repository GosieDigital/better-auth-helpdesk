import type { HelpdeskPermission } from "./permissions.js";
import type { HelpdeskScope } from "./scope.js";

export const TICKET_STATUSES = ["open", "pending", "resolved", "closed"] as const;
export const TICKET_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
export const MESSAGE_VISIBILITIES = ["public", "internal"] as const;

export type TicketStatus = (typeof TICKET_STATUSES)[number];
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];
export type MessageVisibility = (typeof MESSAGE_VISIBILITIES)[number];

export interface Ticket {
  id: string;
  contactId: string;
  subject: string;
  status: TicketStatus;
  priority: TicketPriority;
  /** Better Auth user id of the assigned agent. */
  assigneeId: string | null;
  /** Better Auth organization team id. Always null in single-tenant mode. */
  teamId: string | null;
  /** Increments on every write to the ticket, including new messages. */
  version: number;
  createdAt: Date;
  updatedAt: Date;
  closedAt: Date | null;
}

export interface Conversation {
  id: string;
  /** Null is reserved for ticketless conversations (live chat); 0.0.1 always sets it. */
  ticketId: string | null;
  contactId: string;
  channel: string;
  createdAt: Date;
}

export interface Message {
  id: string;
  conversationId: string;
  authorType: "agent" | "contact";
  /** Better Auth user id for agents. Null once that user is deleted. */
  authorUserId: string | null;
  authorContactId: string | null;
  visibility: MessageVisibility;
  body: string;
  createdAt: Date;
}

/** A customer. Independent of Better Auth users; `userId` is an optional link. */
export interface Contact {
  id: string;
  email: string;
  /** Whether Better Auth had verified `email` when the contact was created. */
  emailVerified: boolean;
  name: string | null;
  userId: string | null;
  createdAt: Date;
}

export type HelpdeskActor =
  | { type: "agent"; userId: string; permissions: ReadonlySet<HelpdeskPermission> }
  /** `ticketId` is set for access tokens, which open exactly one ticket. */
  | { type: "customer"; contactId: string; ticketId?: string | undefined };

/** Who is acting, and in which tenant. Every domain operation requires one. */
export interface HelpdeskAccess {
  scope: HelpdeskScope;
  actor: HelpdeskActor;
}

export interface PageRequest {
  limit: number;
  cursor?: string | undefined;
}

export interface Page<T> {
  items: T[];
  /** Opaque. Null on the last page. */
  nextCursor: string | null;
}
