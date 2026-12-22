import { HelpdeskError } from "../core/errors.js";

/** The last item returned: its sort date, and its id to tell it from others of that date. */
export interface Cursor {
  time: number;
  id: string;
}

// About the years 1020 to 2920, which the date types of every database can compare with.
const MAX_TIME = 3e13;

/**
 * The id comes first because 0.0.1 put it last: its cursors assume another order among equal
 * dates, so following them could skip items.
 */
export const encodeCursor = (tag: string, { time, id }: Cursor): string =>
  btoa(encodeURIComponent(JSON.stringify([tag, id, time])));

/**
 * `tag` names the sort order; a cursor from a differently sorted list is rejected. Only the shape
 * is checked: a cursor is a position that the client chooses, not a proof of anything. What the
 * list may contain is decided by its `where`, never by the cursor.
 */
export function decodeCursor(tag: string, cursor: string): Cursor {
  try {
    const [actualTag, id, time] = JSON.parse(decodeURIComponent(atob(cursor)));
    if (
      actualTag === tag &&
      Number.isInteger(time) &&
      Math.abs(time) <= MAX_TIME &&
      typeof id === "string"
    ) {
      return { time, id };
    }
  } catch {
    // Fall through: malformed input and a wrong shape are the same client error.
  }
  throw new HelpdeskError("INVALID_CURSOR");
}
