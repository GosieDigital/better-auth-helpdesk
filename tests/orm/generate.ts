import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { organizationOptions } from "../integration-options.js";

// The configuration `auth generate` reads to write the schema for one ORM and one database.
const [orm, provider] = (process.env.ORM_TARGET ?? "").split(":");
const database =
  orm === "prisma"
    ? prismaAdapter({}, { provider: provider as "postgresql" })
    : drizzleAdapter({}, { provider: provider as "pg" });

export const auth = betterAuth(organizationOptions(database, { requireTransactions: false }));
