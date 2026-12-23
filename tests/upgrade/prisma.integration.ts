import { PrismaPg } from "@prisma/adapter-pg";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { upgradeStep } from "./step.js";

// Run twice by scripts/upgrade.sh, each time with the client of that version.
const version = process.env.UPGRADE_STEP === "before" ? "published" : "current";
const { PrismaClient } = await import(`./generated/prisma-${version}/client/client.ts`);
const client = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.PRISMA_PG_URL }),
});
upgradeStep("Prisma on PostgreSQL", () =>
  prismaAdapter(client, { provider: "postgresql", transaction: true }),
);
