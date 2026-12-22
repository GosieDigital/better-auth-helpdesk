import type { TicketGuard, TicketQuery } from "../repositories/contract.js";
import { HelpdeskError } from "./errors.js";
import type { HelpdeskPermission } from "./permissions.js";
import type { HelpdeskActor, Ticket, TicketView } from "./types.js";

type Agent = Extract<HelpdeskActor, { type: "agent" }>;

const VIEW_PERMISSIONS = {
  all: "ticket:read",
  assigned: "ticket:read-assigned",
  team: "ticket:read-team",
  unassigned: "ticket:read-unassigned",
} as const satisfies Record<TicketView, HelpdeskPermission>;
const VIEWS = Object.keys(VIEW_PERMISSIONS) as TicketView[];

/**
 * The only place that decides whether somebody may see a ticket, and with it its conversations
 * and messages. An invisible ticket must be answered like a missing one.
 */
export function canSeeTicket(actor: HelpdeskActor, ticket: Ticket): boolean {
  if (actor.type === "customer") {
    return (
      actor.contactId === ticket.contactId && (!actor.ticketId || actor.ticketId === ticket.id)
    );
  }
  const { permissions, userId, teamIds } = actor;
  return (
    permissions.has("ticket:read") ||
    (permissions.has("ticket:read-assigned") && ticket.assigneeId === userId) ||
    (permissions.has("ticket:read-team") && ticket.teamId !== null && teamIds.has(ticket.teamId)) ||
    (permissions.has("ticket:read-unassigned") &&
      ticket.assigneeId === null &&
      ticket.teamId === null)
  );
}

/** The views that together contain what the agent can see, widest first. */
export const grantedViews = ({ permissions }: Agent): TicketView[] =>
  permissions.has("ticket:read")
    ? ["all"]
    : VIEWS.filter((view) => permissions.has(VIEW_PERMISSIONS[view]));

/** `canSeeTicket` as a query, for one view. Added to a client's filters, never replaced by them. */
export function withinView(
  actor: Agent,
  requested: TicketView | undefined,
): Pick<TicketQuery, "within"> {
  const granted = grantedViews(actor);
  const view = requested ?? granted[0];
  // `ticket:read` contains every other view.
  if (!view || !(granted.includes(view) || granted[0] === "all")) {
    throw new HelpdeskError("HELPDESK_FORBIDDEN");
  }
  if (view === "assigned") return { within: { assigneeId: actor.userId } };
  if (view === "team") return { within: { teamIds: [...actor.teamIds] } };
  if (view === "unassigned") return { within: { unassigned: true } };
  return {};
}

/** What the write must find unchanged for `canSeeTicket` to be still true when it happens. */
export function visibilityGuard(actor: HelpdeskActor, ticket: Ticket): TicketGuard {
  if (actor.type === "customer") return { contactId: ticket.contactId };
  if (actor.permissions.has("ticket:read")) return {};
  return { assigneeId: ticket.assigneeId, teamId: ticket.teamId };
}
