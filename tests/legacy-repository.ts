import type { DBAdapter, Where } from "better-auth";
import type { HelpdeskRepository, HelpdeskScope } from "../src/index.js";
import { createBetterAuthRepository } from "../src/repositories/better-auth.js";
import { isDeadlock } from "../src/shared/deadlock.js";

const is = (field: string, value: Where["value"]): Where => ({ field, value });
const isIn = (field: string, value: string[]): Where => ({ field, operator: "in", value });

/**
 * What somebody has who wrote their repository for 0.0.3: none of the optional methods, and the
 * writes by contact and by user that 0.0.3 itself had. Copied from its source, not derived.
 */
export function legacyRepository(adapter: DBAdapter, db = adapter): HelpdeskRepository {
  const {
    contacts: { hold: _, ...contacts },
    tickets: { idsByContact: __, ...tickets },
    ...rest
  } = createBetterAuthRepository(db);
  const inScope = (scope: HelpdeskScope) => is("scopeKey", `${scope.type}:${scope.id}`);
  return {
    ...rest,
    async transaction(work) {
      for (let tries = 1; ; tries++) {
        try {
          return await adapter.transaction((trx) =>
            work(legacyRepository(adapter, trx as DBAdapter)),
          );
        } catch (error) {
          if (tries === 5 || !isDeadlock(error)) throw error;
        }
      }
    },
    tickets: {
      ...tickets,
      async reassignContact(scope, fromId, toId) {
        await db.updateMany({
          model: "helpdeskTicket",
          where: [inScope(scope), is("contactId", fromId)],
          update: { contactId: toId },
        });
      },
    },
    accessTokens: {
      ...rest.accessTokens,
      async deleteByContact(scope, contactId) {
        await db.deleteMany({
          model: "helpdeskAccessToken",
          where: [inScope(scope), is("contactId", contactId)],
        });
      },
    },
    contacts: {
      ...contacts,
      async anonymize(scope, id, now) {
        const nobody = { email: "", emailVerified: false, name: null, userId: null };
        const count = await db.updateMany({
          model: "helpdeskContact",
          where: [inScope(scope), is("id", id), is("mergedIntoId", null), is("deletedAt", null)],
          update: { ...nobody, identityKey: `deleted:${id}`, deletedAt: now },
        });
        if (count === 0) return null;
        return db.updateMany({
          model: "helpdeskContact",
          where: [inScope(scope), is("mergedIntoId", id)],
          update: { ...nobody, deletedAt: now },
        });
      },
      async erase(scope, id, ...others: unknown[]) {
        if (others.some((other) => other !== undefined)) throw new Error("0.0.3 has no ticketIds");
        const mine = [inScope(scope), is("contactId", id)];
        const count = await db.updateMany({
          model: "helpdeskContact",
          where: [inScope(scope), is("id", id), is("mergedIntoId", null)],
          update: { deletedAt: new Date() },
        });
        if (count === 0) return null;
        await db.updateMany({
          model: "helpdeskTicket",
          where: mine,
          update: { updatedAt: new Date() },
        });
        const idsOf = async (model: string, where: Where[]) =>
          (await db.findMany<{ id: string }>({ model, where, limit: 100 })).map((row) =>
            String(row.id),
          );
        await db.deleteMany({ model: "helpdeskAccessToken", where: mine });
        for (;;) {
          const found = await idsOf("helpdeskTicket", mine);
          if (found.length === 0) break;
          const ofTickets = [inScope(scope), isIn("ticketId", found)];
          for (;;) {
            const conversations = await idsOf("helpdeskConversation", ofTickets);
            if (conversations.length === 0) break;
            await db.deleteMany({
              model: "helpdeskMessage",
              where: [inScope(scope), isIn("conversationId", conversations)],
            });
            await db.deleteMany({
              model: "helpdeskConversation",
              where: [inScope(scope), isIn("id", conversations)],
            });
          }
          await db.deleteMany({ model: "helpdeskAccessToken", where: ofTickets });
          await db.deleteMany({
            model: "helpdeskTicket",
            where: [inScope(scope), isIn("id", found)],
          });
        }
        const merged = await db.deleteMany({
          model: "helpdeskContact",
          where: [inScope(scope), is("mergedIntoId", id)],
        });
        await db.deleteMany({ model: "helpdeskContact", where: [inScope(scope), is("id", id)] });
        return merged;
      },
    },
  };
}
