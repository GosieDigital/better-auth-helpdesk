import type { BetterAuthOptions } from "better-auth";
import { organization } from "better-auth/plugins/organization";
import { helpdesk as publishedHelpdesk } from "helpdesk-published";
import { helpdesk } from "../../src/index.js";

export type Version = "published" | "current";
type Database = BetterAuthOptions["database"];

const base = (database: Database) => ({
  baseURL: "http://localhost:3000",
  secret: "test-secret-that-is-long-enough-for-better-auth",
  database,
  emailAndPassword: { enabled: true },
  logger: { disabled: true },
});

/** One application before and after `npm update`: nothing but the version differs. */
export const singleTenant = (version: Version, database: Database, transactions = true) => {
  const options = {
    agents: { resolveRoles: () => "admin" },
    customers: { allowAnonymous: true },
    requireTransactions: transactions,
  };
  const plugin = version === "current" ? helpdesk(options) : publishedHelpdesk(options);
  return { ...base(database), plugins: [plugin] } as ReturnType<typeof base> & {
    plugins: [ReturnType<typeof helpdesk>];
  };
};

/** Has the tables of both, so the databases are created with this one. */
export const multiTenant = (version: Version, database: Database, transactions = true) => {
  const options = {
    tenancy: "organization" as const,
    agents: { roleMapping: { owner: "admin", admin: "agent", member: "viewer" } },
    requireTransactions: transactions,
  };
  const plugin = version === "current" ? helpdesk(options) : publishedHelpdesk(options);
  return {
    ...base(database),
    plugins: [organization({ teams: { enabled: true } }), plugin],
  } as ReturnType<typeof base> & {
    plugins: [ReturnType<typeof organization>, ReturnType<typeof helpdesk>];
  };
};
