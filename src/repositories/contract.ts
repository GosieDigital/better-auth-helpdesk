import type { HelpdeskScope } from "../core/scope.js";
import type { Contact, Conversation, Message, Page, PageRequest, Ticket } from "../core/types.js";
import type { HelpdeskEvent, HelpdeskEventActor, NewHelpdeskEvent } from "../events/events.js";

/**
 * Persistence port. Implement it to store helpdesk data outside the Better Auth
 * database.
 *
 * Rules every implementation must follow:
 * - A `scope` argument is a hard filter. A record in another scope does not exist.
 * - Methods return `null` for "not found"; they throw only for infrastructure failures.
 * - `dedupeKey` and `tokenHash` are unique. A `create` that repeats one must throw: this is
 *   what decides between two identical requests that race.
 * - Lists return every record once, also when many share the same sort value. A malformed
 *   cursor, or one of another sort order, throws `HelpdeskError("INVALID_CURSOR")`. Clients can
 *   make up a well-formed one, so it must never widen what the scope and the filters allow.
 * - Methods marked *system* have no scope argument. They serve the outbox worker and
 *   token resolution, and are never reachable with a client-supplied scope.
 */
export interface HelpdeskRepository {
  readonly capabilities: {
    /** True only if `transaction` rolls back every write when its callback throws. */
    readonly transactions: boolean;
  };

  /**
   * Runs `work` atomically if `capabilities.transactions`, otherwise sequentially.
   * `work` must only use the repository it is given, and may be run more than once.
   */
  transaction<T>(work: (repository: HelpdeskRepository) => Promise<T>): Promise<T>;

  readonly tickets: {
    create(
      scope: HelpdeskScope,
      input: Omit<Ticket, "id"> & { dedupeKey: string },
    ): Promise<Ticket>;
    findById(scope: HelpdeskScope, id: string): Promise<Ticket | null>;
    findByDedupeKey(scope: HelpdeskScope, dedupeKey: string): Promise<Ticket | null>;
    list(scope: HelpdeskScope, query: TicketQuery): Promise<Page<Ticket>>;
    /**
     * Atomically applies `patch`, increments `version`, and returns the new
     * ticket, or `null` if no ticket matches the id and every guard.
     */
    update(
      scope: HelpdeskScope,
      id: string,
      patch: Partial<Omit<Ticket, "id" | "version" | "createdAt" | "contactId">>,
      guard?: { version?: number; status?: Ticket["status"] },
    ): Promise<Ticket | null>;
  };

  readonly conversations: {
    create(scope: HelpdeskScope, input: Omit<Conversation, "id">): Promise<Conversation>;
    findById(scope: HelpdeskScope, id: string): Promise<Conversation | null>;
    /** Oldest first. */
    listByTicket(
      scope: HelpdeskScope,
      ticketId: string,
      page: PageRequest,
    ): Promise<Page<Conversation>>;
  };

  readonly messages: {
    create(
      scope: HelpdeskScope,
      input: Omit<Message, "id"> & { dedupeKey: string },
    ): Promise<Message>;
    findByDedupeKey(scope: HelpdeskScope, dedupeKey: string): Promise<Message | null>;
    list(scope: HelpdeskScope, query: MessageQuery): Promise<Page<Message>>;
  };

  readonly contacts: {
    /**
     * Returns the contact with this `identityKey` or creates it. Safe under
     * concurrency; must be called outside `transaction`.
     */
    findOrCreate(
      scope: HelpdeskScope,
      input: Omit<Contact, "id"> & { identityKey: string },
    ): Promise<{ contact: Contact; created: boolean }>;
    findById(scope: HelpdeskScope, id: string): Promise<Contact | null>;
    /** Returns the new contact, or `null` if there is none with this id. */
    update(
      scope: HelpdeskScope,
      id: string,
      patch: Pick<Contact, "email" | "emailVerified" | "name">,
    ): Promise<Contact | null>;
    findByIdentityKey(scope: HelpdeskScope, identityKey: string): Promise<Contact | null>;
    /** Newest first. */
    list(scope: HelpdeskScope, query: PageRequest & { email?: string }): Promise<Page<Contact>>;
  };

  readonly accessTokens: {
    create(scope: HelpdeskScope, input: Omit<AccessToken, "scope">): Promise<void>;
    /** *System.* Resolves the scope itself: the token is what proves access to it. */
    findByHash(tokenHash: string): Promise<AccessToken | null>;
    deleteExpired(scope: HelpdeskScope, ticketId: string, now: Date): Promise<void>;
    deleteByTicket(scope: HelpdeskScope, ticketId: string): Promise<void>;
  };

  readonly outbox: {
    append(scope: HelpdeskScope, input: OutboxAppend): Promise<OutboxRecord>;
    /** *System.* Pending records whose `availableAt` has passed, oldest first. */
    due(now: Date, limit: number): Promise<OutboxRecord[]>;
    /**
     * *System.* Atomically takes the record if its `attempts` is unchanged:
     * increments `attempts` and hides it until `leaseUntil`. Null if another worker won.
     */
    claim(record: OutboxRecord, leaseUntil: Date): Promise<OutboxRecord | null>;
    /** *System.* Removes a delivered record. */
    complete(record: OutboxRecord): Promise<void>;
    /** *System.* No-op if another worker has since claimed the record. */
    fail(
      record: OutboxRecord,
      outcome: { status: "pending" | "dead"; availableAt: Date; error: string },
    ): Promise<void>;
    listDead(scope: HelpdeskScope, page: PageRequest): Promise<Page<OutboxRecord>>;
    /** Returns false if there is no dead record with this id in the scope. */
    retry(scope: HelpdeskScope, id: string, now: Date): Promise<boolean>;
  };

  /** Permanently deletes everything in the scope. */
  purge(scope: HelpdeskScope): Promise<void>;
}

export interface TicketQuery extends PageRequest {
  status?: readonly Ticket["status"][];
  priority?: readonly Ticket["priority"][];
  /** `null` finds unassigned tickets. */
  assigneeId?: string | null;
  teamId?: string;
  contactId?: string;
  sortBy: "createdAt" | "updatedAt";
  order: "asc" | "desc";
}

export interface MessageQuery extends PageRequest {
  conversationId: string;
  /** Omit to include internal notes. */
  visibility?: Message["visibility"];
  order: "asc" | "desc";
}

export interface AccessToken {
  scope: HelpdeskScope;
  tokenHash: string;
  ticketId: string;
  contactId: string;
  expiresAt: Date;
}

export interface OutboxAppend {
  event: NewHelpdeskEvent;
  actor: HelpdeskEventActor;
  occurredAt: Date;
  availableAt: Date;
  attempts: number;
}

export interface OutboxRecord {
  event: HelpdeskEvent;
  attempts: number;
}
