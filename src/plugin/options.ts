import type { User } from "better-auth";
import type { HelpdeskRoles } from "../core/permissions.js";
import type { HelpdeskScope } from "../core/scope.js";
import type { OutboxOptions } from "../events/dispatcher.js";
import type { HelpdeskHooks } from "../events/hooks.js";
import type { HelpdeskRealtimeProvider } from "../providers/contracts.js";
import type { HelpdeskRepository } from "../repositories/contract.js";
import type { helpdeskSchema } from "./schema.js";

type Awaitable<T> = T | Promise<T>;

/**
 * Connects the application's own users and roles to the helpdesk. No other Better Auth plugin is
 * involved. It gets no session, because it also answers whether somebody can be assigned a ticket.
 *
 * Return the helpdesk roles of the user. Null or an empty list: not an agent.
 */
export type HelpdeskRoleResolver = (input: {
  /** Read from the database, with the additional fields of the application. */
  user: User & Record<string, unknown>;
  scope: HelpdeskScope;
  /** The user's Better Auth organization role. Null in single-tenant mode. */
  organizationRole: string | null;
}) => Awaitable<string | readonly string[] | null>;

export interface HelpdeskOptions {
  /**
   * - `"single"` (default): one helpdesk for the whole application.
   * - `"organization"`: one helpdesk per Better Auth organization. Needs the
   *   `organization()` plugin.
   */
  tenancy?: "single" | "organization";

  /** Who may work in the helpdesk. Nobody can until this grants it. */
  agents?: {
    /** Users with the `admin` helpdesk role. Single-tenant mode only. */
    userIds?: readonly string[];
    /**
     * Maps Better Auth roles to helpdesk roles. The Better Auth role is the member's
     * organization role in organization mode, and `user.role` from the `admin()` plugin
     * in single-tenant mode, if you use that plugin. Replaces the default: `{ owner: "admin", admin: "admin" }`.
     */
    roleMapping?: Readonly<Record<string, string>>;
    /**
     * Decides helpdesk roles yourself; replaces `roleMapping` and `userIds`. In
     * organization mode it only runs for verified members, so it cannot open a
     * helpdesk to outsiders.
     */
    resolveRoles?: HelpdeskRoleResolver;
  };

  /** Adds or replaces helpdesk roles. Built in: `admin`, `agent`, `viewer`, `restricted`. */
  roles?: HelpdeskRoles;

  customers?: {
    /** Accept tickets from visitors without a session. Default false. */
    allowAnonymous?: boolean;
    /**
     * Whether this helpdesk accepts a ticket from this customer: check a captcha, a
     * plan, or which organizations have a public helpdesk. Default: allowed in
     * single-tenant mode, denied in organization mode.
     */
    canSubmit?: (input: {
      scope: HelpdeskScope;
      /** Read from the database, like that of `HelpdeskRoleResolver`. Null for a visitor. */
      user: (User & Record<string, unknown>) | null;
      email: string;
      headers: Headers | undefined;
    }) => Awaitable<boolean>;
    /** Lifetime of a ticket access token. Default 30 days. */
    accessTokenTtlSeconds?: number;
  };

  hooks?: HelpdeskHooks;

  /**
   * Store helpdesk data elsewhere. The plugin then adds no tables to the Better
   * Auth schema.
   */
  repository?: HelpdeskRepository;

  providers?: { realtime?: HelpdeskRealtimeProvider };

  outbox?: OutboxOptions;

  /**
   * Refuse to start if the database adapter cannot roll back. Default false: the
   * plugin logs a warning and writes sequentially.
   */
  requireTransactions?: boolean;

  /** Rename tables and columns. */
  schema?: {
    [Model in keyof typeof helpdeskSchema]?: {
      modelName?: string;
      fields?: { [Field in keyof (typeof helpdeskSchema)[Model]["fields"]]?: string };
    };
  };
}

/** `HelpdeskOptions` with roles and mappings checked. */
export function assertOptions(options: HelpdeskOptions, knownRole: (role: string) => boolean) {
  const { agents, tenancy, customers, outbox } = options;
  for (const role of Object.values(agents?.roleMapping ?? {})) {
    if (!knownRole(role)) fail(`agents.roleMapping refers to the unknown role "${role}"`);
  }
  if (tenancy === "organization" && agents?.userIds) {
    fail("agents.userIds would grant access to every organization; use agents.roleMapping");
  }
  if (agents?.resolveRoles && (agents.userIds || agents.roleMapping)) {
    fail("agents.resolveRoles replaces agents.userIds and agents.roleMapping; set only one");
  }
  for (const [name, value] of [
    ["customers.accessTokenTtlSeconds", customers?.accessTokenTtlSeconds],
    ["outbox.maxAttempts", outbox?.maxAttempts],
    ["outbox.leaseSeconds", outbox?.leaseSeconds],
  ] as const) {
    if (value !== undefined && !(Number.isInteger(value) && value > 0)) {
      fail(`${name} must be a positive integer`);
    }
  }
  if (outbox?.maxAttempts === 1 && outbox.dispatch !== "manual") {
    fail("outbox.maxAttempts must be at least 2 for inline dispatch");
  }
}

export function fail(message: string): never {
  throw new Error(`[helpdesk] ${message}`);
}
