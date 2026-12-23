/**
 * Every permission. New versions add to it, so do not make a role by leaving something out: it
 * would get the new ones too. Since 0.0.3 these include merging, deleting and exporting contacts.
 */
export const HELPDESK_PERMISSIONS = [
  /** Every ticket of the scope. The next three each grant a part of them. */
  "ticket:read",
  "ticket:read-assigned",
  "ticket:read-team",
  "ticket:read-unassigned",
  "ticket:create",
  "ticket:update",
  "ticket:assign",
  "conversation:read",
  "conversation:create",
  "message:create",
  "message:read-internal",
  "message:create-internal",
  /** Every contact of the scope. */
  "contact:read",
  /** Single contacts that have a ticket the agent can see. */
  "contact:read-visible",
  "contact:create",
  "contact:update",
  "contact:merge",
  "contact:delete",
  "contact:export",
  "helpdesk:admin",
] as const;

export type HelpdeskPermission = (typeof HELPDESK_PERMISSIONS)[number];
export type HelpdeskRoles = Record<string, readonly HelpdeskPermission[]>;

// Written out, except for `admin`: a new permission must not reach a role by accident.
export const DEFAULT_ROLES = {
  admin: HELPDESK_PERMISSIONS,
  agent: [
    "ticket:read",
    "ticket:read-assigned",
    "ticket:read-team",
    "ticket:read-unassigned",
    "ticket:create",
    "ticket:update",
    "ticket:assign",
    "conversation:read",
    "conversation:create",
    "message:create",
    "message:read-internal",
    "message:create-internal",
    "contact:read",
    "contact:read-visible",
    "contact:create",
    "contact:update",
  ],
  viewer: ["ticket:read", "conversation:read", "message:read-internal", "contact:read"],
  /** Works on assigned tickets and those of their teams, and sees nothing else. */
  restricted: [
    "ticket:read-assigned",
    "ticket:read-team",
    "ticket:create",
    "ticket:update",
    "ticket:assign",
    "conversation:read",
    "conversation:create",
    "message:create",
    "message:read-internal",
    "message:create-internal",
    "contact:read-visible",
  ],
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
