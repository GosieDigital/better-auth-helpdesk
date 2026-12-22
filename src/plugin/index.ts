import type { AuthContext, BetterAuthPlugin } from "better-auth";
import { mergeSchema } from "better-auth/db";
import { HELPDESK_ERROR_CODES } from "../core/errors.js";
import { compileRoles, DEFAULT_ROLES } from "../core/permissions.js";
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
        fail('tenancy "organization" needs the organization() plugin in your Better Auth config');
      }
      if (
        tenancy !== "organization" &&
        !agents?.userIds?.length &&
        !agents?.resolveRoles &&
        !context.hasPlugin("admin")
      ) {
        context.logger.warn(
          "[helpdesk] Nobody can work in this helpdesk. Set agents.userIds, agents.resolveRoles, or add the admin() plugin.",
        );
      }
      if (reusesIds(context)) {
        fail(
          'generateId "serial" on SQLite reuses the id of a deleted user or organization, and the next one would inherit its tickets. Use another generateId',
        );
      }
      if (!runtimeFor(context).repository.capabilities.transactions) {
        const message =
          "The storage adapter does not support transactions, so a failure can leave partial writes";
        if (requireTransactions) fail(message);
        context.logger.warn(`[helpdesk] ${message}. See docs/DATABASE-DESIGN.md.`);
      }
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

/** Better Auth creates SQLite's serial keys without AUTOINCREMENT. Drizzle and Prisma do not. */
function reusesIds({ adapter, options }: AuthContext): boolean {
  return (
    options.advanced?.database?.generateId === "serial" &&
    adapter.id === "kysely" &&
    (adapter.options as { type?: unknown } | undefined)?.type === "sqlite"
  );
}
