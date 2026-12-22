import type { BetterAuthOptions } from "better-auth";
import { type HelpdeskOptions, helpdesk } from "../src/index.js";

/** The options of every instance in this suite. Migrate the database with these. */
export const integrationOptions = (
  database: BetterAuthOptions["database"],
  options: HelpdeskOptions = {},
  generateId?: "uuid" | "serial",
) =>
  ({
    baseURL: "http://localhost:3000",
    secret: "test-secret-that-is-long-enough-for-better-auth",
    database,
    emailAndPassword: { enabled: true },
    logger: { disabled: true },
    ...(generateId && { advanced: { database: { generateId } } }),
    plugins: [
      helpdesk({
        agents: { resolveRoles: () => "admin" },
        requireTransactions: true,
        ...options,
      }),
    ],
  }) satisfies BetterAuthOptions;
