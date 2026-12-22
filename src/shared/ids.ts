/** Without control characters: PostgreSQL cannot store NUL, and a line break splits a mail header. */
export const SINGLE_LINE = /^\P{Cc}+$/u;

const FORMATS: Record<string, RegExp> = {
  uuid: /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i,
  serial: /^\d{1,9}$/,
};

/**
 * The format of the ids that this installation generates. Compare only after the database has
 * failed: PostgreSQL throws on a malformed id instead of not finding it, but an id from before a
 * change of `generateId` is still good where the column is text.
 */
export const idFormat = (generateId: unknown): RegExp =>
  FORMATS[generateId as string] ?? SINGLE_LINE;
