import type { AuthContext, BetterAuthPlugin } from "better-auth";
import { mergeSchema } from "better-auth/db";
import { HELPDESK_ERROR_CODES } from "../core/errors.js";
import { compileRoles, DEFAULT_ROLES } from "../core/permissions.js";
import type { HelpdeskRepository } from "../repositories/contract.js";
import { createEndpoints } from "./endpoints.js";
import { assertOptions, fail, type HelpdeskOptions } from "./options.js";
import { createRuntime, type HelpdeskRuntime } from "./runtime.js";
import { helpdeskSchema } from "./schema.js";

/** Headless helpdesk for Better Auth. */
export function helpdesk(options: HelpdeskOptions = {}) {
  assertOptions(options, compileRoles({ ...DEFAULT_ROLES, ...options.roles }).has);

  // Keyed by adapter: the auth context object is copied per request, its adapter is not.
  const runtimes = new WeakMap<object, HelpdeskRuntime>();
  const runtimeFor = (context: AuthContext): HelpdeskRuntime => {
    let runtime = runtimes.get(context.adapter);
    if (!runtime) {
      runtime = createRuntime(options, context);
      runtimes.set(context.adapter, runtime);
    }
    return runtime;
  };

  return {
    id: "helpdesk",
    init(context) {
      const { agents, tenancy, requireTransactions } = options;
      if (tenancy === "organization" && !context.hasPlugin("organization")) {
        fail('tenancy "organization" needs the organization() plugin');
      }
      if (
        tenancy !== "organization" &&
        !agents?.userIds?.length &&
        !agents?.resolveRoles &&
        !context.hasPlugin("admin")
      ) {
        context.logger.warn(
          "[helpdesk] Nobody is an agent. Set agents.userIds or agents.resolveRoles.",
        );
      }
      const { repository, service } = runtimeFor(context);
      assertRepository(repository);
      const database = databaseOf(context.adapter);
      // There, Better Auth creates serial keys without AUTOINCREMENT.
      if (
        database === "kysely:sqlite" &&
        context.options.advanced?.database?.generateId === "serial"
      ) {
        fail(
          'generateId "serial" on SQLite reuses the ids of deleted users, and the next user would inherit their tickets',
        );
      }
      if (!repository.capabilities.transactions) {
        const message =
          "The adapter has no transactions, so a failure can leave partial writes, and contacts cannot be merged or deleted";
        if (requireTransactions) fail(message);
        context.logger.warn(`[helpdesk] ${message}. See docs/DATABASE-DESIGN.md.`);
      }
      // There, Prisma looks for the row and then updates it by id alone, without our guard.
      if (database === "prisma:mysql" && !options.repository) {
        context.logger.warn(
          "[helpdesk] Prisma on MySQL lets concurrent updates overwrite each other. See docs/DATABASE-DESIGN.md.",
        );
      }
      return {
        options: {
          databaseHooks: {
            user: {
              update: {
                // Only cleans up: a token is compared with the account whenever it is used.
                after: async (user: { id: string } | null) => {
                  // Better Auth 1.7.21 also calls this when there was no such user.
                  if (!user) return;
                  try {
                    await service.accountChanged(user.id);
                  } catch (error) {
                    // The account is changed already. There is nothing to abort.
                    context.logger.error(
                      "[helpdesk] Could not update an account's contacts",
                      error,
                    );
                  }
                },
              },
              delete: {
                // The database does this only where it has foreign keys, and enforces them.
                after: async ({ id }) => {
                  try {
                    await repository.transaction((tx) => tx.forgetUser(id));
                  } catch (error) {
                    // The user is gone already. There is nothing to abort.
                    context.logger.error("[helpdesk] Could not forget a deleted user", error);
                  }
                },
              },
            },
          },
        },
      };
    },
    schema: (options.repository
      ? {}
      : mergeSchema(helpdeskSchema, options.schema)) as typeof helpdeskSchema,
    endpoints: createEndpoints(runtimeFor),
    rateLimit: [
      { pathMatcher: (path) => path === "/helpdesk/customer/ticket/create", window: 60, max: 5 },
      { pathMatcher: (path) => path === "/helpdesk/customer/message/send", window: 60, max: 20 },
    ],
    $ERROR_CODES: HELPDESK_ERROR_CODES,
    options,
  } satisfies BetterAuthPlugin;
}

/** A repository written for an earlier version would fail in the middle of an operation. */
function assertRepository(repository: HelpdeskRepository) {
  for (const [part, method] of [
    ["counters", "next"],
    ["counters", "ensure"],
    ["tickets", "findByNumber"],
    ["tickets", "assignNumber"],
    ["tickets", "listUnnumbered"],
    ["tickets", "reassignContact"],
    ["contacts", "lock"],
    ["contacts", "markMerged"],
    ["contacts", "anonymize"],
    ["contacts", "erase"],
    ["accessTokens", "deleteByContact"],
  ] as const) {
    const methods = repository[part] as Record<string, unknown> | undefined;
    if (typeof methods?.[method] !== "function") {
      fail(`The repository lacks ${part}.${method}(), which is required since 0.0.3`);
    }
  }
  if (typeof repository.forgetUser !== "function") {
    fail("The repository lacks forgetUser(), which is required since 0.0.3");
  }
}

/** For example "kysely:sqlite" or "prisma:mysql". */
function databaseOf({ id, options }: AuthContext["adapter"]): string {
  const { type, provider } = (options ?? {}) as { type?: unknown; provider?: unknown };
  return `${id}:${provider ?? type}`;
}
