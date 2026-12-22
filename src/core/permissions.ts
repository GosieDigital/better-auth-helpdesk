export const HELPDESK_PERMISSIONS = [
  "ticket:read",
  "ticket:create",
  "ticket:update",
  "ticket:assign",
  "conversation:read",
  "conversation:create",
  "message:create",
  "message:read-internal",
  "message:create-internal",
  "contact:read",
  "contact:create",
  "helpdesk:admin",
] as const;

export type HelpdeskPermission = (typeof HELPDESK_PERMISSIONS)[number];
export type HelpdeskRoles = Record<string, readonly HelpdeskPermission[]>;

export const DEFAULT_ROLES = {
  admin: HELPDESK_PERMISSIONS,
  agent: HELPDESK_PERMISSIONS.filter((permission) => permission !== "helpdesk:admin"),
  viewer: ["ticket:read", "conversation:read", "message:read-internal", "contact:read"],
} as const satisfies HelpdeskRoles;

const NONE: ReadonlySet<HelpdeskPermission> = new Set();

/** Compiles role definitions once so a request only does map and set lookups. */
export function compileRoles(roles: HelpdeskRoles) {
  // A Map, not an object: role names come from the database and must not reach the prototype.
  const byRole = new Map(Object.entries(roles).map(([name, list]) => [name, new Set(list)]));
  return {
    has: (role: string) => byRole.has(role),
    /** Union of all known roles. Unknown role names grant nothing. */
    permissionsFor(names: readonly string[]): ReadonlySet<HelpdeskPermission> {
      if (names.length === 1) return byRole.get(names[0] as string) ?? NONE;
      const union = new Set<HelpdeskPermission>();
      for (const name of names) {
        for (const permission of byRole.get(name) ?? NONE) union.add(permission);
      }
      return union;
    },
  };
}
