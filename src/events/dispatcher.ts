import type { HelpdeskAccess } from "../core/types.js";
import type { HelpdeskRealtimeProvider } from "../providers/contracts.js";
import type { HelpdeskRepository, OutboxRecord } from "../repositories/contract.js";
import type { HelpdeskEventType, NewHelpdeskEvent } from "./events.js";
import { AFTER_HOOKS, type HelpdeskAfterHook, type HelpdeskAfterHooks } from "./hooks.js";

export interface OutboxOptions {
  /**
   * - `"inline"` (default): try each event right after commit; the sweep only handles retries.
   * - `"manual"`: only store events; the sweep makes every delivery.
   */
  dispatch?: "inline" | "manual";
  /** Deliveries per event before it is marked dead. Default 8. */
  maxAttempts?: number;
  /** How long one delivery may take before another worker may retry it. Default 60. */
  leaseSeconds?: number;
}

export interface SweepResult {
  delivered: number;
  retrying: number;
  dead: number;
}

interface DispatcherDeps {
  repository: HelpdeskRepository;
  hooks: HelpdeskAfterHooks;
  realtime: HelpdeskRealtimeProvider | undefined;
  options: OutboxOptions;
  logError: (message: string, error: unknown) => void;
  /** Better Auth's `runInBackgroundOrAwait`. */
  background: (task: Promise<unknown>) => unknown;
}

export type Dispatcher = ReturnType<typeof createDispatcher>;

export function createDispatcher(deps: DispatcherDeps) {
  const { repository, hooks, realtime, logError } = deps;
  const inline = deps.options.dispatch !== "manual";
  const maxAttempts = deps.options.maxAttempts ?? 8;
  const leaseMs = (deps.options.leaseSeconds ?? 60) * 1000;
  const lease = () => new Date(Date.now() + leaseMs);

  const isSubscribed = (type: HelpdeskEventType) =>
    realtime !== undefined || hooks[AFTER_HOOKS[type]] !== undefined;

  async function deliver(record: OutboxRecord): Promise<keyof SweepResult> {
    const { event, attempts } = record;
    try {
      const hook = hooks[AFTER_HOOKS[event.type]] as
        | HelpdeskAfterHook<HelpdeskEventType>
        | undefined;
      await hook?.(event, { repository });
      await realtime?.publish(event);
    } catch (error) {
      const dead = attempts >= maxAttempts;
      logError(`Delivery ${attempts} of ${event.type} ${event.id} failed`, error);
      await repository.outbox.fail(record, {
        status: dead ? "dead" : "pending",
        availableAt: new Date(Date.now() + backoffMs(attempts)),
        error: kindOf(error),
      });
      return dead ? "dead" : "retrying";
    }
    await repository.outbox.complete(record);
    return "delivered";
  }

  return {
    /** Stores events in the caller's transaction. Events nobody listens to are skipped. */
    async record(
      tx: HelpdeskRepository,
      { scope, actor }: HelpdeskAccess,
      events: readonly NewHelpdeskEvent[],
      occurredAt: Date,
    ): Promise<OutboxRecord[]> {
      const records: OutboxRecord[] = [];
      for (const event of events) {
        if (!isSubscribed(event.type)) continue;
        records.push(
          await tx.outbox.append(scope, {
            event,
            actor: {
              type: actor.type,
              id: actor.type === "agent" ? actor.userId : actor.contactId,
            },
            occurredAt,
            // Inline events are born claimed by this process, which saves a write per event.
            attempts: inline ? 1 : 0,
            availableAt: inline ? lease() : occurredAt,
          }),
        );
      }
      return records;
    },

    /** Never rejects: the operation has already committed. */
    async afterCommit(records: readonly OutboxRecord[]): Promise<void> {
      if (!inline || records.length === 0) return;
      const task = (async () => {
        for (const record of records) {
          // An earlier hook was slow. From here on the sweep may deliver this one.
          if (Date.now() >= record.event.occurredAt.getTime() + leaseMs) return;
          try {
            await deliver(record);
          } catch (error) {
            // Storage failed. The lease expires and the sweep picks the event up.
            logError(`Could not record the delivery of event ${record.event.id}`, error);
          }
        }
      })();
      await deps.background(task);
    },

    /** Delivers due events. Safe to run from several workers at once. */
    async sweep(limit: number): Promise<SweepResult> {
      const result: SweepResult = { delivered: 0, retrying: 0, dead: 0 };
      for (const due of await repository.outbox.due(new Date(), limit)) {
        try {
          if (due.attempts >= maxAttempts) {
            // Its last worker died mid-delivery. Do not let a poison event loop forever.
            await repository.outbox.fail(due, {
              status: "dead",
              availableAt: new Date(),
              error: "Delivery did not finish",
            });
            result.dead++;
            continue;
          }
          const record = await repository.outbox.claim(due, lease());
          if (record) result[await deliver(record)]++;
        } catch (error) {
          // Storage failed. The event becomes due again when its lease expires.
          logError(`Could not record the delivery of event ${due.event.id}`, error);
          result.retrying++;
        }
      }
      return result;
    },
  };
}

/** 10s, 20s, 40s ... capped at one hour. */
const backoffMs = (attempts: number) => Math.min(5000 * 2 ** attempts, 3_600_000);

/**
 * Its name and code. Not the message: it may name a person, and would outlive their deletion.
 * The log has it. Anybody can throw anything, so what does not look like a name or code is left out.
 */
function kindOf(error: unknown): string {
  try {
    const { name, code } = error as { name?: unknown; code?: unknown };
    const parts = error instanceof Error ? [name, code] : [];
    return (
      parts
        .filter((part) => /^[\w.-]{1,64}$/.test(typeof part === "object" ? "" : `${part ?? ""}`))
        .join(" ") || "unknown"
    );
  } catch {
    return "unknown";
  }
}
