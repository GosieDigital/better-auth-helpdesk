/**
 * The tenant boundary. A scope is only ever produced by server-side resolution
 * (see `plugin/access.ts`), never copied from client input.
 */
export type HelpdeskScope = { type: "instance"; id: string } | { type: "organization"; id: string };

/** Storage form of a scope: one column, so no query can apply half of it. */
export const toScopeKey = (scope: HelpdeskScope): string => `${scope.type}:${scope.id}`;

export function fromScopeKey(key: string): HelpdeskScope {
  const separator = key.indexOf(":");
  const type = key.slice(0, separator);
  const id = key.slice(separator + 1);
  if ((type !== "instance" && type !== "organization") || !id) {
    throw new Error("[helpdesk] Corrupt scope key in storage");
  }
  return { type, id };
}
