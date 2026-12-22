import type { HelpdeskEvent } from "../events/events.js";

/**
 * Pushes committed events to connected clients. Wired in 0.0.1: `publish` is
 * called for every event with the same at-least-once delivery as after hooks.
 *
 * Events include internal notes (`visibility: "internal"`). Filter them before
 * publishing to a channel a customer can subscribe to.
 */
export interface HelpdeskRealtimeProvider {
  publish(event: HelpdeskEvent): void | Promise<void>;
}

/*
 * The contracts below are design previews. Nothing in 0.0.1 calls them, the
 * plugin has no option to accept them, and they may change before they are wired.
 */

/** @experimental Not consumed in 0.0.1. */
export interface HelpdeskEmailProvider {
  send(message: {
    /** Pass to the provider as an idempotency key where supported. */
    idempotencyKey: string;
    to: string;
    subject: string;
    text: string;
    html?: string;
    /** For example `Message-ID`, `In-Reply-To` and `References`. */
    headers?: Record<string, string>;
  }): Promise<{ providerMessageId: string | null }>;
}

/** @experimental Not consumed in 0.0.1. */
export interface HelpdeskStorageProvider {
  createUploadUrl(input: {
    key: string;
    contentType: string;
    maxBytes: number;
  }): Promise<{ url: string; expiresAt: Date }>;
  createDownloadUrl(input: { key: string }): Promise<{ url: string; expiresAt: Date }>;
  delete(input: { key: string }): Promise<void>;
}

/** @experimental Not consumed in 0.0.1. */
export interface HelpdeskQueueProvider {
  enqueue(job: { name: string; payload: Record<string, unknown>; runAt?: Date }): Promise<void>;
}

/** @experimental Not consumed in 0.0.1. */
export interface HelpdeskSearchProvider {
  index(document: { scopeKey: string; ticketId: string; text: string }): Promise<void>;
  /** Must filter by `scopeKey`; results are re-read through the scoped repository. */
  search(query: {
    scopeKey: string;
    text: string;
    limit: number;
  }): Promise<{ ticketIds: string[] }>;
}
