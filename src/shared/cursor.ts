import { HelpdeskError } from "../core/errors.js";

/**
 * Position in a list sorted by one date field. `seen` holds the ids already
 * returned at exactly `time`: Better Auth `where` clauses cannot nest, so the
 * usual `(time, id) < (x, y)` comparison is not expressible.
 */
export interface Cursor {
  time: number;
  seen: string[];
}

const MAX_DATE = 8.64e15;

export const encodeCursor = (tag: string, { time, seen }: Cursor): string =>
  btoa(encodeURIComponent(JSON.stringify([tag, time, ...seen])));

/** `tag` names the sort order; a cursor from a differently sorted list is rejected. */
export function decodeCursor(tag: string, cursor: string): Cursor {
  try {
    const value: unknown = JSON.parse(decodeURIComponent(atob(cursor)));
    if (Array.isArray(value)) {
      const [actualTag, time, ...seen] = value as unknown[];
      if (
        actualTag === tag &&
        Number.isInteger(time) &&
        Math.abs(time as number) <= MAX_DATE &&
        seen.length > 0 &&
        seen.every((id) => typeof id === "string")
      ) {
        return { time: time as number, seen: seen as string[] };
      }
    }
  } catch {
    // Fall through: malformed input and a wrong shape are the same client error.
  }
  throw new HelpdeskError("INVALID_CURSOR");
}
