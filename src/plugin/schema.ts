import type { BetterAuthPluginDBSchema } from "better-auth";
import { MODELS } from "../repositories/better-auth.js";

const required = { type: "string", required: true } as const;
const optional = { type: "string", required: false } as const;
const date = { type: "date", required: true } as const;

const user = { model: "user", field: "id", onDelete: "set null" } as const;
// Contacts are only removed by a scope purge. A single cascade path (through the
// ticket) keeps the schema valid on SQL Server.
const contact = { model: MODELS.contact, field: "id", onDelete: "no action" } as const;
const ticket = { model: MODELS.ticket, field: "id", onDelete: "cascade" } as const;

/** `scopeKey` leads every compound index because it leads every query. */
export const helpdeskSchema = {
  [MODELS.contact]: {
    fields: {
      scopeKey: required,
      /** `user:<id>` or `email:<address>`: what makes a contact the same contact. */
      identityKey: required,
      email: required,
      emailVerified: { type: "boolean", required: true },
      name: optional,
      userId: { ...optional, references: user, index: true },
      createdAt: date,
    },
    indexes: [
      { fields: ["scopeKey", "identityKey"], unique: true },
      { fields: ["scopeKey", "createdAt"] },
    ],
  },
  [MODELS.ticket]: {
    fields: {
      scopeKey: required,
      contactId: { ...required, references: contact },
      subject: required,
      status: required,
      priority: required,
      assigneeId: { ...optional, references: user },
      teamId: optional,
      version: { type: "number", required: true },
      dedupeKey: { ...required, unique: true },
      createdAt: date,
      updatedAt: date,
      closedAt: { type: "date", required: false },
    },
    indexes: [
      { fields: ["scopeKey", "createdAt"] },
      { fields: ["scopeKey", "updatedAt"] },
      { fields: ["scopeKey", "contactId"] },
      { fields: ["scopeKey", "assigneeId"] },
    ],
  },
  [MODELS.conversation]: {
    fields: {
      scopeKey: required,
      ticketId: { ...optional, references: ticket },
      contactId: { ...required, references: contact },
      channel: required,
      createdAt: date,
    },
    indexes: [{ fields: ["scopeKey", "ticketId"] }],
  },
  [MODELS.message]: {
    fields: {
      scopeKey: required,
      conversationId: {
        ...required,
        references: { model: MODELS.conversation, field: "id", onDelete: "cascade" },
      },
      authorType: required,
      authorUserId: { ...optional, references: user },
      authorContactId: { ...optional, references: contact },
      visibility: required,
      body: required,
      dedupeKey: { ...required, unique: true },
      createdAt: date,
    },
    indexes: [{ fields: ["scopeKey", "conversationId", "createdAt"] }],
  },
  [MODELS.accessToken]: {
    fields: {
      scopeKey: required,
      tokenHash: { ...required, unique: true },
      ticketId: { ...required, references: ticket },
      contactId: { ...required, references: contact },
      expiresAt: date,
      createdAt: date,
    },
    indexes: [{ fields: ["scopeKey", "ticketId"] }],
  },
  [MODELS.outbox]: {
    fields: {
      scopeKey: required,
      type: required,
      payload: required,
      status: required,
      attempts: { type: "number", required: true },
      availableAt: date,
      lastError: optional,
      createdAt: date,
    },
    indexes: [{ fields: ["status", "availableAt"] }, { fields: ["scopeKey", "status"] }],
  },
} as const satisfies BetterAuthPluginDBSchema;
