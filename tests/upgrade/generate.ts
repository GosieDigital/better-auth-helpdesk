import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { multiTenant, type Version } from "./options.js";

// What `auth generate` reads, once with the published plugin and once with this one.
const [orm, provider] = (process.env.ORM_TARGET ?? "").split(":");
const database =
  orm === "prisma"
    ? prismaAdapter({}, { provider: provider as "postgresql" })
    : drizzleAdapter({}, { provider: provider as "pg" });

export const auth = betterAuth(multiTenant(process.env.UPGRADE_FROM as Version, database, false));
