/** Every error the helpdesk raises on purpose: `[HTTP status, default message]`. */
const DEFINITIONS = {
  HELPDESK_UNAUTHORIZED: ["UNAUTHORIZED", "Authentication is required"],
  HELPDESK_FORBIDDEN: ["FORBIDDEN", "You do not have access to this helpdesk operation"],
  ORGANIZATION_REQUIRED: ["BAD_REQUEST", "An organization is required"],
  SUBMISSION_NOT_ALLOWED: ["FORBIDDEN", "This helpdesk does not accept this submission"],
  TICKET_NOT_FOUND: ["NOT_FOUND", "Ticket not found"],
  CONVERSATION_NOT_FOUND: ["NOT_FOUND", "Conversation not found"],
  CONTACT_NOT_FOUND: ["NOT_FOUND", "Contact not found"],
  CONTACT_CONFLICT: ["CONFLICT", "The contact was changed, merged, or its address is taken"],
  CONTACT_MANAGED_BY_ACCOUNT: ["CONFLICT", "The contact belongs to a user account"],
  TRANSACTIONS_REQUIRED: ["NOT_IMPLEMENTED", "The database adapter has no transactions"],
  EVENT_NOT_FOUND: ["NOT_FOUND", "Event not found"],
  TICKET_CLOSED: ["CONFLICT", "The ticket is closed"],
  TICKET_CONFLICT: ["CONFLICT", "The ticket was changed by someone else"],
  IDEMPOTENCY_CONFLICT: ["CONFLICT", "The original request did not complete"],
  INVALID_ASSIGNEE: ["BAD_REQUEST", "The assignee is not an agent of this helpdesk"],
  INVALID_TEAM: ["BAD_REQUEST", "The team does not exist in this helpdesk"],
  INVALID_CURSOR: ["BAD_REQUEST", "The pagination cursor is invalid"],
  OPERATION_REJECTED: ["UNPROCESSABLE_ENTITY", "The operation was rejected"],
  HOOK_FAILED: ["INTERNAL_SERVER_ERROR", "The operation could not be completed"],
} as const;

export type HelpdeskErrorCode = keyof typeof DEFINITIONS;
export type HelpdeskErrorStatus = (typeof DEFINITIONS)[HelpdeskErrorCode][0];

/**
 * A deliberate, client-safe failure. Throw
 * `new HelpdeskError("OPERATION_REJECTED", "reason")` from a before hook to
 * reject an operation; the message is returned to the caller.
 */
export class HelpdeskError extends Error {
  override readonly name = "HelpdeskError";
  readonly code: HelpdeskErrorCode;
  readonly status: HelpdeskErrorStatus;

  constructor(code: HelpdeskErrorCode, message?: string, options?: ErrorOptions) {
    super(message ?? DEFINITIONS[code][1], options);
    this.code = code;
    this.status = DEFINITIONS[code][0];
  }
}

export const HELPDESK_ERROR_CODES = Object.fromEntries(
  Object.entries(DEFINITIONS).map(([code, [, message]]) => [code, { code, message }]),
) as { [K in HelpdeskErrorCode]: { readonly code: K; message: string } };
