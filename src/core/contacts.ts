import type { ContactDeletionMode } from "../events/events.js";
import type { HelpdeskBeforeHooks } from "../events/hooks.js";
import type { HelpdeskRepository, NewContact } from "../repositories/contract.js";
import { sha256 } from "../shared/crypto.js";
import { HelpdeskError } from "./errors.js";
import { type Operations, requireAgent } from "./operations.js";
import type { HelpdeskScope } from "./scope.js";
import type {
  Contact,
  Conversation,
  HelpdeskAccess,
  Message,
  Page,
  PageRequest,
  Ticket,
} from "./types.js";
import { grantedViews, withinView } from "./visibility.js";

const EVERYTHING = 100;

export function createContactOperations(
  { repository, hooks }: { repository: HelpdeskRepository; hooks: HelpdeskBeforeHooks },
  { commit, runBefore }: Operations,
) {
  async function findContact(scope: HelpdeskScope, id: string): Promise<Contact> {
    const contact = await repository.contacts.findById(scope, id);
    if (!contact) throw new HelpdeskError("CONTACT_NOT_FOUND");
    return contact;
  }

  async function canSeeContact({ scope, actor }: HelpdeskAccess, contactId: string) {
    if (actor.type !== "agent") return false;
    if (actor.permissions.has("contact:read")) return true;
    if (!actor.permissions.has("contact:read-visible")) return false;
    for (const view of grantedViews(actor)) {
      const { items } = await repository.tickets.list(scope, {
        ...withinView(actor, view),
        contactId,
        limit: 1,
        sortBy: "createdAt",
        order: "desc",
      });
      if (items.length > 0) return true;
    }
    return false;
  }

  /** What cannot be undone must not stop halfway. */
  function requireTransactions() {
    if (!repository.capabilities.transactions) throw new HelpdeskError("TRANSACTIONS_REQUIRED");
  }

  const mergedInto = (scope: HelpdeskScope, contactId: string) =>
    readAll((page) => repository.contacts.list(scope, { ...page, mergedIntoId: contactId }));

  /** The only way tickets change hands. The caller has decided that these two belong together. */
  async function merge(access: HelpdeskAccess, source: Contact, target: Contact): Promise<Contact> {
    const { scope, actor } = access;
    requireTransactions();
    // One account would get the tickets of another.
    if (source.userId) throw new HelpdeskError("CONTACT_MANAGED_BY_ACCOUNT");
    await runBefore(() =>
      hooks.beforeContactMerge?.({
        scope,
        actor,
        source: Object.freeze({ ...source }),
        target: Object.freeze({ ...target }),
      }),
    );
    const now = new Date();
    return commit(access, now, async (tx, emit) => {
      // Always in the same order, so that A into B and B into A do not wait for each other.
      for (const { id, version } of [source, target].sort((a, b) => (a.id < b.id ? -1 : 1))) {
        // Changed, merged or deleted since: not what the caller and the hook decided about.
        const { contacts } = tx;
        const held = contacts.hold
          ? await contacts.hold(scope, id, { version })
          : await contacts.lock(scope, id, { version });
        if (!held) {
          throw new HelpdeskError("CONTACT_CONFLICT");
        }
      }
      await tx.tickets.reassignContact(scope, source.id, target.id);
      await tx.accessTokens.deleteByContact(scope, source.id);
      await tx.contacts.markMerged(scope, source.id, target.id, now);
      emit({
        type: "contact.merged",
        data: { sourceId: source.id, targetId: target.id },
      });
      return target;
    });
  }

  return {
    /** Whether an agent may know about this contact. False for customers. */
    canSeeContact,

    async createContact(
      { scope, actor }: HelpdeskAccess,
      input: { email: string; name?: string | undefined },
    ): Promise<{ contact: Contact; created: boolean }> {
      // The answer may be an existing contact.
      requireAgent(actor, "contact:create", "contact:read");
      return repository.contacts.findOrCreate(scope, await emailContact(input));
    },

    async getContact(access: HelpdeskAccess, contactId: string): Promise<Contact> {
      const { actor } = access;
      if (actor.type !== "agent" || !actor.permissions.has("contact:read")) {
        requireAgent(actor, "contact:read-visible");
      }
      if (!(await canSeeContact(access, contactId))) throw new HelpdeskError("CONTACT_NOT_FOUND");
      return findContact(access.scope, contactId);
    },

    async listContacts(
      { scope, actor }: HelpdeskAccess,
      query: PageRequest & { email?: string | undefined },
    ): Promise<Page<Contact>> {
      requireAgent(actor, "contact:read");
      const { email, limit, cursor } = query;
      return repository.contacts.list(scope, {
        limit,
        cursor,
        ...(email !== undefined && { email: normalizeEmail(email) }),
      });
    },

    async updateContact(
      access: HelpdeskAccess,
      input: {
        contactId: string;
        email?: string | undefined;
        name?: string | null | undefined;
        expectedVersion?: number | undefined;
      },
    ): Promise<Contact> {
      const { scope, actor } = access;
      requireAgent(actor, "contact:update", "contact:read");
      const contact = await findContact(scope, input.contactId);
      if (contact.mergedIntoId || contact.deletedAt) throw new HelpdeskError("CONTACT_NOT_FOUND");
      // Their account decides, and would overwrite the change with the next ticket.
      if (contact.userId) throw new HelpdeskError("CONTACT_MANAGED_BY_ACCOUNT");
      const version = input.expectedVersion ?? contact.version;
      if (version !== contact.version) throw new HelpdeskError("CONTACT_CONFLICT");

      const email = input.email === undefined ? contact.email : normalizeEmail(input.email);
      const name = input.name === undefined ? contact.name : input.name;
      const changed = (["email", "name"] as const).filter(
        (field) => (field === "email" ? email : name) !== contact[field],
      );
      if (changed.length === 0) return contact;
      const moved = changed.includes("email");
      const identityKey = await emailIdentityKey(email);
      try {
        return await commit(access, new Date(), async (tx, emit) => {
          const updated = await tx.contacts.update(
            scope,
            contact.id,
            { name, ...(moved && { email, emailVerified: false, identityKey }) },
            { version },
          );
          if (!updated) throw new HelpdeskError("CONTACT_CONFLICT");
          // They were sent to the old address.
          if (moved) await tx.accessTokens.deleteByContact(scope, contact.id);
          emit({ type: "contact.updated", data: { contactId: contact.id, changed } });
          return updated;
        });
      } catch (error) {
        // Adapters report unique violations differently, so look for the other contact instead.
        const owner = moved && (await repository.contacts.findByIdentityKey(scope, identityKey));
        if (owner && owner.id !== contact.id) throw new HelpdeskError("CONTACT_CONFLICT");
        throw error;
      }
    },

    async mergeContacts(
      access: HelpdeskAccess,
      { sourceId, targetId }: { sourceId: string; targetId: string },
    ): Promise<Contact> {
      // It moves tickets, all of which the agent must be allowed to see.
      requireAgent(access.actor, "contact:merge", "contact:read", "ticket:read");
      const source = await findContact(access.scope, sourceId);
      const target = await findContact(access.scope, targetId);
      if (source.deletedAt || target.deletedAt) throw new HelpdeskError("CONTACT_NOT_FOUND");
      // Repeated. Nothing is left to do.
      if (source.mergedIntoId === target.id) return target;
      if (source.id === target.id || source.mergedIntoId || target.mergedIntoId) {
        throw new HelpdeskError("CONTACT_CONFLICT");
      }
      return merge(access, source, target);
    },

    async deleteContact(
      access: HelpdeskAccess,
      { contactId, mode }: { contactId: string; mode: ContactDeletionMode },
    ): Promise<void> {
      const { scope, actor } = access;
      requireAgent(actor, "contact:delete", "contact:read", "ticket:read");
      requireTransactions();
      const contact = await findContact(scope, contactId);
      // An anonymized contact can still be erased.
      if (contact.mergedIntoId || (contact.deletedAt && mode !== "erase")) {
        throw new HelpdeskError("CONTACT_NOT_FOUND");
      }
      const merged = await mergedInto(scope, contact.id);
      await runBefore(() =>
        hooks.beforeContactDelete?.({
          scope,
          actor,
          contact: Object.freeze({ ...contact }),
          mergedContacts: Object.freeze(merged),
          mode,
        }),
      );
      const now = new Date();
      const erase = mode === "erase";
      for (let tries = 1; ; tries++) {
        const last = tries === 5;
        let late = false;
        let ticketIds: string[] | undefined;
        // Without `hold`, everything is locked and moved by contact, as in 0.0.3.
        if (erase && repository.contacts.hold && repository.tickets.idsByContact) {
          ticketIds = [];
          // Whoever files without pause is faster than us each time. The last attempt does not look:
          // once it has the contact nobody can file, and then it locks whatever tickets there are.
          for (const { id } of last ? [] : [contact, ...merged]) {
            ticketIds.push(...(await repository.tickets.idsByContact(scope, id)));
          }
        }
        try {
          return await commit(access, now, async (tx, emit) => {
            // We never leave anything with a merged contact, but 0.0.2 files for them if it still
            // runs. Before any read, for the reason that `erase` gives.
            for (const { id } of erase && !ticketIds ? merged : []) {
              await tx.accessTokens.deleteByContact(scope, id);
              await tx.tickets.reassignContact(scope, id, contact.id);
            }
            const deleted = erase
              ? await tx.contacts.erase(
                  scope,
                  contact.id,
                  ticketIds,
                  last ? merged.map(({ id }) => id) : undefined,
                )
              : await tx.contacts.anonymize(scope, contact.id, now);
            if (deleted === null) throw new HelpdeskError("CONTACT_NOT_FOUND");
            late = deleted < 0;
            // Merges only ever add. Nobody has been asked about one that came in meanwhile.
            if (deleted !== merged.length) throw new HelpdeskError("CONTACT_CONFLICT");
            for (const { id } of erase ? [] : [contact, ...merged]) {
              await tx.accessTokens.deleteByContact(scope, id);
            }
            emit({ type: "contact.deleted", data: { contactId: contact.id, mode } });
          });
        } catch (error) {
          // A ticket was filed after we had read which ones there are.
          if (!late || last) throw error;
        }
      }
    },

    /** One page of tickets, each with everything in it. Not a snapshot. */
    async exportContact(
      access: HelpdeskAccess,
      input: PageRequest & { contactId: string; includeInternal?: boolean | undefined },
    ) {
      const { scope, actor } = access;
      requireAgent(actor, "contact:export", "contact:read", "ticket:read", "conversation:read");
      if (input.includeInternal) requireAgent(actor, "message:read-internal");
      const contact = await findContact(scope, input.contactId);
      if (contact.mergedIntoId) throw new HelpdeskError("CONTACT_NOT_FOUND");
      const contactId = contact.id;

      const merged = await mergedInto(scope, contactId);
      const { items, nextCursor } = await repository.tickets.list(scope, {
        contactId,
        limit: input.limit,
        cursor: input.cursor,
        sortBy: "createdAt",
        order: "asc",
      });
      const tickets = [];
      for (const ticket of items) {
        const conversations = [];
        for (const conversation of await readAll((page) =>
          repository.conversations.listByTicket(scope, ticket.id, page),
        )) {
          const messages = await readAll((page) =>
            repository.messages.list(scope, {
              ...page,
              conversationId: conversation.id,
              order: "asc",
              ...(!input.includeInternal && { visibility: "public" }),
            }),
          );
          conversations.push({
            ...toExportedConversation(conversation),
            messages: messages.map(toExportedMessage),
          });
        }
        tickets.push({ ...toExportedTicket(ticket), conversations });
      }
      // For each page: a client can make up a cursor, and leave out the first one.
      await commit(access, new Date(), async (_, emit) =>
        emit({ type: "contact.exported", data: { contactId } }),
      );
      return {
        contact: toExportedContact(contact),
        /** Identities whose tickets this contact took over. They appear as message authors. */
        mergedContacts: merged.map(toExportedContact),
        tickets: { items: tickets, nextCursor },
      };
    },
  };
}

async function readAll<T>(read: (page: PageRequest) => Promise<Page<T>>): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await read({ limit: EVERYTHING, cursor });
    items.push(...page.items);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return items;
}

// What an export contains. Allow-lists: agents' ids are other people's data.

const toExportedContact = ({ id, email, emailVerified, name, userId, createdAt }: Contact) => ({
  id,
  email,
  emailVerified,
  name,
  userId,
  createdAt,
});
const toExportedTicket = (ticket: Ticket) => ({
  id: ticket.id,
  number: ticket.number,
  subject: ticket.subject,
  status: ticket.status,
  priority: ticket.priority,
  createdAt: ticket.createdAt,
  closedAt: ticket.closedAt,
});
const toExportedConversation = ({ id, channel, createdAt }: Conversation) => ({
  id,
  channel,
  createdAt,
});
const toExportedMessage = (message: Message) => ({
  id: message.id,
  authorType: message.authorType,
  authorContactId: message.authorContactId,
  visibility: message.visibility,
  body: message.body,
  createdAt: message.createdAt,
});

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

/** Hashed, because an address can be longer than an indexed MySQL column. */
export const emailIdentityKey = async (normalized: string): Promise<string> =>
  `email:${await sha256(normalized)}`;

/** A contact known only by an address somebody typed. Never linked to a user. */
export async function emailContact(input: {
  email: string;
  name?: string | undefined;
}): Promise<NewContact> {
  const email = normalizeEmail(input.email);
  return {
    identityKey: await emailIdentityKey(email),
    email,
    emailVerified: false,
    name: input.name ?? null,
    userId: null,
    createdAt: new Date(),
  };
}
