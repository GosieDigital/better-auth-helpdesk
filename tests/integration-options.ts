import type { BetterAuthOptions } from "better-auth";
import { organization } from "better-auth/plugins/organization";
import { type HelpdeskOptions, helpdesk } from "../src/index.js";

/** Better Auth with nothing but the helpdesk. */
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
    user: { changeEmail: { enabled: true, updateEmailWithoutVerification: true } },
    logger: { disabled: true },
    ...(generateId && { advanced: { database: { generateId } } }),
    plugins: [
      helpdesk({
        agents: { resolveRoles: () => "admin" },
        requireTransactions: true,
        ...options,
      }),
    ] as [ReturnType<typeof helpdesk>],
  }) satisfies BetterAuthOptions;

const organizations = () => organization({ teams: { enabled: true } });

/**
 * The same with organizations and teams. Migrate the database with these: the tables contain
 * those of `integrationOptions`.
 */
export const organizationOptions = (
  database: BetterAuthOptions["database"],
  options: HelpdeskOptions = {},
  generateId?: "uuid" | "serial",
) => {
  const core = integrationOptions(
    database,
    {
      tenancy: "organization",
      agents: { roleMapping: { owner: "admin", admin: "agent", member: "restricted" } },
      ...options,
    },
    generateId,
  );
  return {
    ...core,
    plugins: [organizations(), core.plugins[0]] as [
      ReturnType<typeof organizations>,
      ReturnType<typeof helpdesk>,
    ],
  } satisfies BetterAuthOptions;
};
