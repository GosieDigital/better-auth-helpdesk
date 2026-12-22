const CODES = /\b(40P01|40001|ER_LOCK_DEADLOCK|P2034)\b/;

/**
 * Whether the database aborted a transaction because it and another one waited for each other.
 * PostgreSQL's two codes, MySQL's, and Prisma's. An ORM may put the driver's error in `cause`.
 */
export function isDeadlock(error: unknown): boolean {
  const { code, message, cause } = Object(error);
  return CODES.test(`${code} ${message}`) || (cause ? isDeadlock(cause) : false);
}
