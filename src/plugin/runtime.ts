import type { AuthContext, User } from "better-auth";
import { APIError } from "better-auth/api";
import { compileRoles, DEFAULT_ROLES } from "../core/permissions.js";
import type { HelpdeskScope } from "../core/scope.js";
import { createHelpdeskService } from "../core/service.js";
import { createDispatcher } from "../events/dispatcher.js";
import { createBetterAuthRepository } from "../repositories/better-auth.js";
import { idFormat, SINGLE_LINE } from "../shared/ids.js";
import type { HelpdeskOptions } from "./options.js";

export type HelpdeskRuntime = ReturnType<typeof createRuntime>;
export type HelpdeskUser = User & Record<string, unknown>;

export const SINGLE_TENANT_SCOPE: HelpdeskScope = { type: "instance", id: "default" };
const DEFAULT_ROLE_MAPPING = { owner: "admin", admin: "admin" };
const TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

/** Everything that depends on the Better Auth context, built once per context. */
export function createRuntime(options: HelpdeskOptions, context: AuthContext) {
  const { adapter, logger } = context;
  const roles = compileRoles({ ...DEFAULT_ROLES, ...options.roles });
  const mapping = new Map(Object.entries(options.agents?.roleMapping ?? DEFAULT_ROLE_MAPPING));
  const adminIds = new Set(options.agents?.userIds);
  const organizationMode = options.tenancy === "organization";
  // `user.role` is only trustworthy when the admin plugin owns it. Without that
  // plugin it could be an additional field that users set themselves.
  const trustUserRole = !organizationMode && context.hasPlugin("admin");
  const logError = (message: string, error: unknown) =>
    logger.error(`[helpdesk] ${message}`, error);

  const ids = idFormat(context.options.advanced?.database?.generateId);
  const repository = options.repository ?? createBetterAuthRepository(adapter, ids);
  const dispatcher = createDispatcher({
    repository,
    hooks: options.hooks ?? {},
    realtime: options.providers?.realtime,
    options: options.outbox ?? {},
    logError,
    background: context.runInBackgroundOrAwait,
  });

  /** The member's scope and role, or null. Uses the stored id, never the requested one. */
  async function findMembership(organizationId: string, userId: string) {
    const member = await adapter.findOne<{ organizationId: string; role: string }>({
      model: "member",
      where: [
        { field: "organizationId", value: organizationId },
        { field: "userId", value: userId },
      ],
    });
    return (
      member && {
        scope: { type: "organization", id: String(member.organizationId) } as HelpdeskScope,
        role: member.role,
      }
    );
  }

  async function permissionsOf(
    user: HelpdeskUser,
    scope: HelpdeskScope,
    memberRole: string | null,
  ) {
    const resolve = options.agents?.resolveRoles;
    if (resolve) {
      const resolved = await resolve({ user, scope, organizationRole: memberRole });
      return roles.permissionsFor(typeof resolved === "string" ? [resolved] : (resolved ?? []));
    }
    if (!organizationMode && adminIds.has(user.id)) return roles.permissionsFor(["admin"]);
    const source = organizationMode ? memberRole : trustUserRole ? user.role : null;
    if (typeof source !== "string") return roles.permissionsFor([]);
    // Better Auth stores several roles as one comma-separated string.
    const mapped = source.split(",").flatMap((role) => mapping.get(role.trim()) ?? []);
    return roles.permissionsFor(mapped);
  }

  const service = createHelpdeskService({
    repository,
    dispatcher,
    hooks: options.hooks ?? {},
    accessTokenTtlSeconds: options.customers?.accessTokenTtlSeconds ?? TOKEN_TTL_SECONDS,
    isAuthError: (error) => error instanceof APIError,
    logError,
    directory: {
      async isAgent(scope, userId) {
        const user = await adapter.findOne<HelpdeskUser>({
          model: "user",
          where: [{ field: "id", value: userId }],
        });
        if (!user) return false;
        const member = organizationMode ? await findMembership(scope.id, userId) : null;
        if (organizationMode && !member) return false;
        return (await permissionsOf(user, scope, member?.role ?? null)).has("ticket:read");
      },
      async teamExists(scope, teamId) {
        const teams = context.getPlugin("organization")?.options as
          | { teams?: { enabled?: boolean } }
          | undefined;
        if (!organizationMode || !teams?.teams?.enabled) return false;
        const team = await adapter.findOne({
          model: "team",
          where: [
            { field: "id", value: teamId },
            { field: "organizationId", value: scope.id },
          ],
        });
        return team !== null;
      },
    },
  });

  return {
    options,
    organizationMode,
    repository,
    dispatcher,
    service,
    findMembership,
    permissionsOf,
    logError,
    /** A custom repository has ids of its own, about which nothing is known. */
    ids: options.repository ? SINGLE_LINE : ids,
    /** Null if the organization does not exist. */
    async findOrganizationScope(organizationId: string): Promise<HelpdeskScope | null> {
      const organization = await adapter.findOne<{ id: string }>({
        model: "organization",
        where: [{ field: "id", value: organizationId }],
      });
      return organization && { type: "organization", id: String(organization.id) };
    },
  };
}
