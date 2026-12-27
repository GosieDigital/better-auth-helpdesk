const CODES = ["40P01", "40001", "ER_LOCK_DEADLOCK", "P2034"];

/**
 * Whether the database aborted a transaction because it and another one waited for each other.
 * PostgreSQL's two codes, MySQL's, and Prisma's. An ORM may put the driver's error in `cause`.
 *
 * Only what is in `code` counts. A message can hold what somebody has written, or an id. Prisma's
 * errors without a code are the exception: they quote that of PostgreSQL in their message.
 */
export function isDeadlock(error: unknown): boolean {
  const { code, message, cause } = Object(error);
  if (cause) return CODES.includes(code) || isDeadlock(cause);
  return code === undefined
    ? /PostgresError \{ code: "(40P01|40001)"/.test(message)
    : CODES.includes(code);
}
