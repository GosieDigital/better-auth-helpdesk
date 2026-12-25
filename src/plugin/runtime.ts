import type { AuthContext, User } from "better-auth";
import { APIError } from "better-auth/api";
import { compileRoles, DEFAULT_ROLES } from "../core/permissions.js";
import type { HelpdeskScope } from "../core/scope.js";
import { createHelpdeskService } from "../core/service.js";
import { createDispatcher } from "../events/dispatcher.js";
import { createBetterAuthRepository } from "../repositories/better-auth.js";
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
  const adminPlugin = context.hasPlugin("admin");
  const trustUserRole = !organizationMode && adminPlugin;
  const logError = (message: string, error: unknown) =>
    logger.error(`[helpdesk] ${message}`, error);

  const repository = options.repository ?? createBetterAuthRepository(adapter);
  const dispatcher = createDispatcher({
    repository,
    hooks: options.hooks ?? {},
    realtime: options.providers?.realtime,
    options: options.outbox ?? {},
    logError,
    background: context.runInBackgroundOrAwait,
  });

  /**
   * The user's row, for whatever depends on more than their id. The copy in a session lacks the
   * fields with `returned: false`, and in a secondary storage it stays when the row changes.
   */
  const findUser = (userId: string) =>
    adapter.findOne<HelpdeskUser>({ model: "user", where: [{ field: "id", value: userId }] });

  /** Otherwise the tables of the teams do not exist. */
  function hasTeams(): boolean {
    const plugin = context.getPlugin("organization")?.options as
      | { teams?: { enabled?: boolean } }
      | undefined;
    return organizationMode && plugin?.teams?.enabled === true;
  }

  /** The teams of this organization that the user is in. */
  async function teamIdsOf(scope: HelpdeskScope, userId: string): Promise<ReadonlySet<string>> {
    const teamIds = new Set<string>();
    if (!hasTeams()) return teamIds;
    // Page by page: without a limit, Better Auth returns the first 100 rows and says nothing.
    const limit = 100;
    let after: string | undefined;
    for (;;) {
      const memberships = await adapter.findMany<{ id: string; teamId: string }>({
        model: "teamMember",
        where: [
          { field: "userId", value: userId },
          ...(after ? [{ field: "id", operator: "gt", value: after } as const] : []),
        ],
        sortBy: { field: "id", direction: "asc" },
        limit,
      });
      if (memberships.length === 0) return teamIds;
      // They cover every organization of the user. Only the team knows which one it is in.
      const teams = await adapter.findMany<{ id: string }>({
        model: "team",
        where: [
          { field: "organizationId", value: scope.id },
          { field: "id", operator: "in", value: memberships.map(({ teamId }) => String(teamId)) },
        ],
        limit,
      });
      for (const team of teams) teamIds.add(String(team.id));
      if (memberships.length < limit) return teamIds;
      after = memberships.at(-1)?.id;
    }
  }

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
    // Better Auth ends the sessions of a user it bans, but not if the row is changed by others. It
    // removes an expired ban only when the user signs in.
    const { banned, banExpires } = user as { banned?: boolean; banExpires?: Date | null };
    if (adminPlugin && banned && !(banExpires && new Date(banExpires).getTime() <= Date.now())) {
      return roles.permissionsFor([]);
    }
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
    findAccount: findUser,
    isAuthError: (error) => error instanceof APIError,
    logError,
    directory: {
      async isAgent(scope, userId) {
        const user = await findUser(userId);
        if (!user) return false;
        const member = organizationMode ? await findMembership(scope.id, userId) : null;
        if (organizationMode && !member) return false;
        const permissions = await permissionsOf(user, scope, member?.role ?? null);
        // They must be able to see what they get.
        return permissions.has("ticket:read") || permissions.has("ticket:read-assigned");
      },
      async userId(id) {
        const user = await findUser(id);
        return user && String(user.id);
      },
      async teamId(scope, id) {
        if (!hasTeams()) return null;
        const team = await adapter.findOne<{ id: string }>({
          model: "team",
          where: [
            { field: "id", value: id },
            { field: "organizationId", value: scope.id },
          ],
        });
        return team && String(team.id);
      },
    },
  });

  return {
    options,
    organizationMode,
    repository,
    dispatcher,
    service,
    findUser,
    findMembership,
    teamIdsOf,
    permissionsOf,
    logError,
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
