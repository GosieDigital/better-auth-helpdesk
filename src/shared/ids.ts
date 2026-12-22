/** Without control characters: PostgreSQL cannot store NUL, and a line break splits a mail header. */
export const SINGLE_LINE = /^\P{Cc}+$/u;

/**
 * Whether the database refused a value because of its format. With UUID and serial ids it does
 * so instead of not finding a malformed one. PostgreSQL's codes are "invalid text", "out of
 * range" and "invalid character"; Prisma has them
 * only in the message. MySQL takes the NaN of a serial id for a column.
 */
export function isMalformedValue(error: unknown): boolean {
  const { code, message, cause } = Object(error);
  return cause ? isMalformedValue(cause) : /\b22(P02|003|021)\b|'NaN'/.test(`${code} ${message}`);
}
