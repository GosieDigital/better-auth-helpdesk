import { HelpdeskError } from "../core/errors.js";

/** The last item returned: its sort date, and its id to tell it from others of that date. */
export interface Cursor {
  time: number;
  id: string;
}

// About the years 1020 to 2920, which the date types of every database can compare with.
const MAX_TIME = 3e13;

export const encodeCursor = (tag: string, { time, id }: Cursor): string =>
  btoa(encodeURIComponent(JSON.stringify([tag, time, id])));

/** `tag` names the sort order; a cursor from a differently sorted list is rejected. */
export function decodeCursor(tag: string, cursor: string): Cursor {
  try {
    const [actualTag, time, id, extra] = JSON.parse(decodeURIComponent(atob(cursor)));
    if (
      actualTag === tag &&
      Number.isInteger(time) &&
      Math.abs(time) <= MAX_TIME &&
      typeof id === "string" &&
      extra === undefined
    ) {
      return { time, id };
    }
  } catch {
    // Fall through: malformed input and a wrong shape are the same client error.
  }
  throw new HelpdeskError("INVALID_CURSOR");
}
