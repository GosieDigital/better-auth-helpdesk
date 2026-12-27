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
 * - The guards of an update decide together with the write, not before it.
 * - Inside a transaction, rows are locked in this order: contacts, tickets, the counter. Only
 *   `contacts.erase` may have to lock tickets later. A transaction that the database aborts
 *   because of a deadlock is run again, a limited number of times. Nothing else is.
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
    findByNumber(scope: HelpdeskScope, number: number): Promise<Ticket | null>;
    list(scope: HelpdeskScope, query: TicketQuery): Promise<Page<Ticket>>;
    /**
     * Atomically applies `patch`, increments `version`, and returns the new
     * ticket, or `null` if no ticket matches the id and every guard.
     */
    update(
      scope: HelpdeskScope,
      id: string,
      patch: Partial<Omit<Ticket, "id" | "number" | "version" | "createdAt" | "contactId">>,
      guard?: TicketGuard,
    ): Promise<Ticket | null>;
    /** Moves every ticket of one contact to another. Changes neither `version` nor `updatedAt`. */
    reassignContact(scope: HelpdeskScope, fromId: string, toId: string): Promise<void>;
    /**
     * The ids of all tickets of a contact. Optional, and only asked if there is a `contacts.hold`:
     * then `contacts.erase` gets them, and it is asked again after that. Implement both, or none.
     */
    idsByContact?(scope: HelpdeskScope, contactId: string): Promise<string[]>;
    /** *System.* Tickets without a number, oldest first. */
    listUnnumbered(limit: number): Promise<{ scope: HelpdeskScope; id: string }[]>;
    /** Returns false if there is no such ticket, or if it has a number already. */
    assignNumber(scope: HelpdeskScope, id: string, number: number): Promise<boolean>;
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

  readonly counters: {
    /** Creates the scope's counter at 0 if it has none. Must be called outside `transaction`. */
    ensure(scope: HelpdeskScope): Promise<void>;
    /**
     * Atomically takes the next ticket number, which nobody else ever gets, or returns null if
     * there is no counter. Holds the counter until the transaction ends, so take it last.
     */
    next(scope: HelpdeskScope): Promise<number | null>;
  };

  readonly contacts: {
    /**
     * Returns the contact with this `identityKey` or creates it. Safe under
     * concurrency; must be called outside `transaction`.
     */
    findOrCreate(
      scope: HelpdeskScope,
      input: NewContact,
    ): Promise<{ contact: Contact; created: boolean }>;
    findById(scope: HelpdeskScope, id: string): Promise<Contact | null>;
    /**
     * Keeps others from locking or changing the contact until the transaction ends, and changes
     * nothing. Null if it does not exist, was merged or anonymized, or is not what `guard` says.
     * The database must compare the guard with the current row, after it has waited for others.
     * Do not compare the result instead: MySQL may return the row as it was before the wait.
     */
    lock(scope: HelpdeskScope, id: string, guard?: ContactGuard): Promise<Contact | null>;
    /**
     * Locks the contact as `lock` does, until the transaction ends, and says only whether it did:
     * false under the conditions under which `lock` returns null. They are those of the row as it
     * is after any wait, so put them into the statement that locks.
     *
     * Must not read, neither before nor after. On MySQL, the first plain read of a transaction
     * fixes what all later ones see, and the caller has more locks to wait for. If you count the
     * rows that an update found, count those that matched, not those that changed.
     *
     * Optional. Without it, merging uses `lock`, and merging and erasing find the tickets by their
     * contact, as in 0.0.3. That may make others wait on MySQL. It is correct there only if
     * `tickets.reassignContact` and `accessTokens.deleteByContact` write by contact and do not read
     * first, as in 0.0.3. Those of our own repository read first, so do not take `hold` from it.
     */
    hold?(scope: HelpdeskScope, id: string, guard?: ContactGuard): Promise<boolean>;
    /**
     * Atomically applies `patch` and increments `version`. Null under the conditions of `lock`, or
     * if `version` is another one. Throws if another contact has the `identityKey`.
     */
    update(
      scope: HelpdeskScope,
      id: string,
      patch: Partial<Pick<NewContact, "email" | "emailVerified" | "name" | "identityKey">>,
      guard: { version: number },
    ): Promise<Contact | null>;
    /**
     * Turns a locked contact into a tombstone that points to `targetId`, together with every
     * contact merged into it before. Frees its `identityKey`.
     */
    markMerged(scope: HelpdeskScope, id: string, targetId: string, now: Date): Promise<void>;
    /**
     * Removes name, address, user and `identityKey` from the contact and from those merged into
     * it. Returns how many had been merged into it, or null under the conditions of `lock`.
     */
    anonymize(scope: HelpdeskScope, id: string, now: Date): Promise<number | null>;
    /**
     * Permanently deletes the contact, those merged into it, and all their tickets with everything
     * in them. Returns how many had been merged into it, or null if it does not exist or is
     * merged itself. Do not rely on cascading foreign keys, and lock the tickets before you look
     * for their messages: some may be on their way.
     *
     * Without `ticketIds`, the caller has moved the tickets of merged contacts to this one before.
     *
     * `ticketIds` are those of the contact and of all merged into it, read before the transaction.
     * Only given if there are `hold` and `idsByContact`. Lock the contact, then these, and only
     * then read. **Others may have been filed in between, so the list is a hint, not the truth.**
     * There are two correct answers to a ticket that is not in it:
     * - Delete it as well, with everything in it, also what was committed after your first read.
     *   Lock it before you look for its messages. On MySQL, a plain read does not show them.
     * - Return -1. The caller rolls back, and the erasure fails with `CONTACT_CONFLICT`.
     *
     * Never leave it behind and return a count. The caller asks this transaction's
     * `idsByContact` and then fails as well. But it sees no more than the transaction does: nothing
     * that was committed after a read before the lock on MySQL, and nothing whose ticket is gone.
     */
    erase(scope: HelpdeskScope, id: string, ticketIds?: readonly string[]): Promise<number | null>;
    findByIdentityKey(scope: HelpdeskScope, identityKey: string): Promise<Contact | null>;
    /**
     * *System.* Every contact with this `userId`, in all scopes. Optional: without it, the contacts
     * of an account whose address changes follow, and lose their tokens, only when the user files
     * the next ticket or a token is issued. Until then such tokens are refused, but stay stored.
     */
    listByUser?(userId: string): Promise<{ scope: HelpdeskScope; contact: Contact }[]>;
    /**
     * Newest first, without merged and anonymized contacts. With `mergedIntoId`, only those that
     * were merged into this one.
     */
    list(
      scope: HelpdeskScope,
      query: PageRequest & { email?: string; mergedIntoId?: string },
    ): Promise<Page<Contact>>;
  };

  readonly accessTokens: {
    create(scope: HelpdeskScope, input: Omit<AccessToken, "scope">): Promise<void>;
    /** *System.* Resolves the scope itself: the token is what proves access to it. */
    findByHash(tokenHash: string): Promise<AccessToken | null>;
    deleteExpired(scope: HelpdeskScope, ticketId: string, now: Date): Promise<void>;
    deleteByTicket(scope: HelpdeskScope, ticketId: string): Promise<void>;
    deleteByContact(scope: HelpdeskScope, contactId: string): Promise<void>;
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

  /**
   * *System.* Removes the id of a deleted user from every scope: their tickets become
   * unassigned, their messages and contacts stay without it. No `version` changes.
   */
  forgetUser(userId: string): Promise<void>;
}

export type NewContact = Pick<
  Contact,
  "email" | "emailVerified" | "name" | "userId" | "createdAt"
> & { identityKey: string };

/** What must be true of the stored contact for a lock to be given. */
export interface ContactGuard {
  version?: number;
  identityKey?: string;
}

/** What must be true of the stored ticket for an update to happen. `null` means "none". */
export interface TicketGuard {
  version?: number;
  status?: Ticket["status"];
  contactId?: string;
  assigneeId?: string | null;
  teamId?: string | null;
}

export interface TicketQuery extends PageRequest {
  status?: readonly Ticket["status"][];
  priority?: readonly Ticket["priority"][];
  /** `null` finds unassigned tickets. */
  assigneeId?: string | null;
  teamId?: string;
  contactId?: string;
  /**
   * What the caller may see. Applies in addition to the filters above, never instead of one. No
   * team at all means an empty page. `unassigned` means neither an agent nor a team.
   */
  within?: { assigneeId: string } | { teamIds: readonly string[] } | { unassigned: true };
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
