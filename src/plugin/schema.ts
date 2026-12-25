import type { BetterAuthPluginDBSchema } from "better-auth";
import { MODELS } from "../repositories/better-auth.js";

const required = { type: "string", required: true } as const;
const optional = { type: "string", required: false } as const;
const date = { type: "date", required: true } as const;

const user = { model: "user", field: "id", onDelete: "set null" } as const;
// Whoever deletes a contact deletes what refers to it first.
const contact = { model: MODELS.contact, field: "id", onDelete: "no action" } as const;
const ticket = { model: MODELS.ticket, field: "id", onDelete: "cascade" } as const;

/** `scopeKey` leads every compound index because it leads every query. */
export const helpdeskSchema = {
  [MODELS.contact]: {
    fields: {
      scopeKey: required,
      /**
       * What makes a contact the same contact: `user:<id>` or `email:<sha256 of the address>`.
       * `merged:<id>` and `deleted:<id>` once it has given that up.
       */
      identityKey: required,
      email: required,
      emailVerified: { type: "boolean", required: true },
      name: optional,
      userId: { ...optional, references: user, index: true },
      // Required with a default, so that existing rows get 0. Incrementing NULL gives NULL. Better
      // Auth's own migration writes the default when it adds the column, not when it creates the
      // table. We always write a value; 0.0.2 does not. See docs/UPGRADING.md.
      version: { type: "number", required: true, defaultValue: 0 },
      // No foreign key: a contact and those merged into it are deleted together.
      mergedIntoId: optional,
      mergedAt: { type: "date", required: false },
      deletedAt: { type: "date", required: false },
      createdAt: date,
    },
    indexes: [
      { fields: ["scopeKey", "identityKey"], unique: true },
      { fields: ["scopeKey", "createdAt"] },
      { fields: ["scopeKey", "mergedIntoId"] },
    ],
  },
  /** One row per scope: the last ticket number that was given out. */
  [MODELS.counter]: {
    fields: {
      scopeKey: { ...required, unique: true },
      value: { type: "number", required: true },
    },
  },
  [MODELS.ticket]: {
    fields: {
      scopeKey: required,
      number: { type: "number", required: false },
      /**
       * `<scopeKey>#<number>`. Better Auth refuses a unique compound index over an optional
       * column, and tickets from 0.0.2 have no number.
       */
      numberKey: { ...optional, unique: true },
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
      { fields: ["contactId"] },
      { fields: ["assigneeId"] },
      // None on `teamId`: on MySQL it is a TEXT column since 0.0.1, which cannot be indexed.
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
    indexes: [
      { fields: ["scopeKey", "ticketId"] },
      { fields: ["ticketId"] },
      { fields: ["contactId"] },
    ],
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
    indexes: [
      { fields: ["scopeKey", "conversationId", "createdAt"] },
      { fields: ["conversationId"] },
      { fields: ["authorContactId"] },
      { fields: ["authorUserId"] },
    ],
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
    indexes: [
      { fields: ["scopeKey", "ticketId"] },
      { fields: ["ticketId"] },
      { fields: ["contactId"] },
    ],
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
