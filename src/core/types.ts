import type { HelpdeskPermission } from "./permissions.js";
import type { HelpdeskScope } from "./scope.js";

export const TICKET_STATUSES = ["open", "pending", "resolved", "closed"] as const;
export const TICKET_PRIORITIES = ["low", "normal", "high", "urgent"] as const;
export const MESSAGE_VISIBILITIES = ["public", "internal"] as const;

/** Which tickets a list contains. An agent without `ticket:read` reads one view at a time. */
export const TICKET_VIEWS = ["all", "assigned", "team", "unassigned"] as const;

export type TicketView = (typeof TICKET_VIEWS)[number];
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];
export type MessageVisibility = (typeof MESSAGE_VISIBILITIES)[number];

export interface Ticket {
  id: string;
  /** For people. Unique and rising within the scope, with gaps. Null on a ticket from 0.0.2. */
  number: number | null;
  contactId: string;
  subject: string;
  status: TicketStatus;
  priority: TicketPriority;
  /** Better Auth user id of the assigned agent. */
  assigneeId: string | null;
  /** Better Auth organization team id. Always null in single-tenant mode. */
  teamId: string | null;
  /**
   * Increments when somebody changes the ticket or adds a message or conversation. Not when its
   * assignee is deleted, or its contact merged.
   */
  version: number;
  createdAt: Date;
  updatedAt: Date;
  closedAt: Date | null;
}

export interface Conversation {
  id: string;
  /** Null is reserved for ticketless conversations (live chat); 0.0.1 always sets it. */
  ticketId: string | null;
  /** Who opened it. Stays when the ticket moves to another contact. */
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
  /** Stays when this contact is merged into another. */
  authorContactId: string | null;
  visibility: MessageVisibility;
  body: string;
  createdAt: Date;
}

/** A customer. Independent of Better Auth users; `userId` is an optional link. */
export interface Contact {
  id: string;
  /** Empty once the contact is anonymized. */
  email: string;
  /** Whether Better Auth had verified `email` when the contact was last written. */
  emailVerified: boolean;
  name: string | null;
  userId: string | null;
  /** Increments when somebody changes the contact. Not when a ticket or token is made for it. */
  version: number;
  /** Set on a merged contact: the one that has its tickets now. */
  mergedIntoId: string | null;
  mergedAt: Date | null;
  /** Set on an anonymized contact. */
  deletedAt: Date | null;
  createdAt: Date;
}

export type HelpdeskActor =
  | {
      type: "agent";
      userId: string;
      permissions: ReadonlySet<HelpdeskPermission>;
      /** Their teams in this scope. Only loaded where it matters: empty with `ticket:read`. */
      teamIds: ReadonlySet<string>;
    }
  /** `ticketId` is set for access tokens, which open exactly one ticket. */
  | { type: "customer"; contactId: string; ticketId?: string | undefined };

/** Who is acting, and in which tenant. Every domain operation requires one. */
export interface HelpdeskAccess {
  scope: HelpdeskScope;
  actor: HelpdeskActor;
  /** Of the access token that opened this, to look again before a write. */
  tokenHash?: string | undefined;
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
