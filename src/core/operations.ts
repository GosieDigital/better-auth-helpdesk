import type { Dispatcher } from "../events/dispatcher.js";
import type { NewHelpdeskEvent } from "../events/events.js";
import type { HelpdeskBeforeHooks } from "../events/hooks.js";
import type { HelpdeskRepository } from "../repositories/contract.js";
import { HelpdeskError, type HelpdeskErrorCode } from "./errors.js";
import type { HelpdeskPermission } from "./permissions.js";
import type { HelpdeskScope } from "./scope.js";
import type { HelpdeskAccess, HelpdeskActor, Ticket } from "./types.js";
import { canSeeTicket, grantedViews } from "./visibility.js";

/** Answers questions about Better Auth users and teams for the domain. */
export interface AgentDirectory {
  /** Whether the user can be given tickets. */
  isAgent(scope: HelpdeskScope, userId: string): Promise<boolean>;
  /** These return the stored id: the database may also find it under another spelling. */
  userId(id: string): Promise<string | null>;
  teamId(scope: HelpdeskScope, id: string): Promise<string | null>;
}

export interface ServiceDeps {
  repository: HelpdeskRepository;
  dispatcher: Dispatcher;
  hooks: HelpdeskBeforeHooks;
  directory: AgentDirectory;
  accessTokenTtlSeconds: number;
  /** The user's account as it is stored now. Null if there is none, and throws if nobody can tell. */
  findAccount(userId: string): Promise<{ email: string; emailVerified: boolean } | null>;
  /** Recognizes the auth library's own error, which a before hook may throw to reject. */
  isAuthError: (error: unknown) => boolean;
  logError: (message: string, error: unknown) => void;
}

export type Operations = ReturnType<typeof createOperations>;

/** What the operations on tickets and those on contacts share. */
export function createOperations(deps: ServiceDeps) {
  const { repository, dispatcher } = deps;

  async function visibleTicket(
    { scope, actor }: HelpdeskAccess,
    ticketId: string | null | undefined,
    missing: HelpdeskErrorCode,
  ): Promise<Ticket> {
    const ticket = ticketId && (await repository.tickets.findById(scope, ticketId));
    if (!ticket || !canSeeTicket(actor, ticket)) throw new HelpdeskError(missing);
    return ticket;
  }

  return {
    /** The ticket if the actor can see it now. Otherwise `missing`, whether it exists or not. */
    visibleTicket,

    /** Runs writes and their outbox events in one transaction, then delivers the events. */
    async commit<T>(
      access: HelpdeskAccess,
      now: Date,
      work: (tx: HelpdeskRepository, emit: (event: NewHelpdeskEvent) => void) => Promise<T>,
    ): Promise<T> {
      const { result, records } = await repository.transaction(async (tx) => {
        // Created inside: this callback runs again after a deadlock.
        const events: NewHelpdeskEvent[] = [];
        const result = await work(tx, (event) => events.push(event));
        return { result, records: await dispatcher.record(tx, access, events, now) };
      });
      await dispatcher.afterCommit(records);
      return result;
    },

    async runBefore(run: () => void | Promise<void> | undefined): Promise<void> {
      try {
        await run();
      } catch (error) {
        if (error instanceof HelpdeskError || deps.isAuthError(error)) throw error;
        deps.logError("A before hook failed", error);
        throw new HelpdeskError("HOOK_FAILED", undefined, { cause: error });
      }
    },

    /**
     * Writes to a ticket whose guards may fail. If they do, looks again whether the actor can
     * see the ticket before it tries with the new state.
     */
    async retryOnConflict<T>(
      access: HelpdeskAccess,
      ticket: Ticket,
      missing: HelpdeskErrorCode,
      attempt: (ticket: Ticket) => Promise<T>,
    ): Promise<T> {
      let latest = ticket;
      for (let tries = 1; ; tries++) {
        try {
          return await attempt(latest);
        } catch (error) {
          const changed = error instanceof HelpdeskError && error.code === "TICKET_CONFLICT";
          if (!changed || tries === 5) throw error;
          latest = await visibleTicket(access, ticket.id, missing);
        }
      }
    },
  };
}

function assertPermission(
  actor: Extract<HelpdeskActor, { type: "agent" }>,
  permission: HelpdeskPermission,
): void {
  if (!actor.permissions.has(permission)) throw new HelpdeskError("HELPDESK_FORBIDDEN");
}

/** The caller is an agent with all of these permissions. */
export function requireAgent(
  actor: HelpdeskActor,
  ...permissions: HelpdeskPermission[]
): asserts actor is Extract<HelpdeskActor, { type: "agent" }> {
  if (actor.type !== "agent") throw new HelpdeskError("HELPDESK_FORBIDDEN");
  for (const permission of permissions) assertPermission(actor, permission);
}

/** For what customers may do too: an agent needs the permission, and to see any ticket at all. */
export function requireTicketAccess(actor: HelpdeskActor, permission?: HelpdeskPermission): void {
  if (actor.type !== "agent") return;
  if (permission) assertPermission(actor, permission);
  if (grantedViews(actor).length === 0) throw new HelpdeskError("HELPDESK_FORBIDDEN");
}
