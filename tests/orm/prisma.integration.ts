import { expect, test } from "bun:test";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaPg } from "@prisma/adapter-pg";
import { betterAuth } from "better-auth";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { signUp } from "../harness.js";
import { integrationOptions } from "../integration-options.js";
import { integrationSuite } from "../integration-suite.js";
import { organizationSuite } from "../organization-suite.js";
import { CLEANUP_POSTGRES, tokenCleanupTest } from "../token-cleanup.js";
import { PrismaClient as MysqlClient } from "./generated/prisma-mysql/client/client.js";
import { PrismaClient as PgClient } from "./generated/prisma-postgresql/client/client.js";

// Run by scripts/orm.sh, which generates the clients and creates the tables.
const pg = new PgClient({
  adapter: new PrismaPg({ connectionString: process.env.PRISMA_PG_URL }),
});
const onPostgres = prismaAdapter(pg, { provider: "postgresql", transaction: true });
for (const suite of [integrationSuite, organizationSuite])
  suite("Prisma on PostgreSQL", onPostgres);
tokenCleanupTest("Prisma on PostgreSQL", onPostgres, () => pg.$executeRawUnsafe(CLEANUP_POSTGRES));

test("the generated schema gives `helpdeskContact.version` a default", async () => {
  const rows = await pg.$queryRaw`SELECT column_default AS value FROM information_schema.columns
    WHERE table_name = 'helpdeskContact' AND column_name = 'version'`;
  expect(rows).toEqual([{ value: "0" }]);
});

const mysql = new MysqlClient({
  adapter: new PrismaMariaDb((process.env.PRISMA_MYSQL_URL ?? "").replace("mysql:", "mariadb:")),
});
// Not a supported combination: Prisma looks for the row and then updates it by id alone, so our
// guards do not hold. `test.failing` reports when a new version changes that.
const warnings: string[] = [];
const auth = betterAuth({
  ...integrationOptions(prismaAdapter(mysql, { provider: "mysql", transaction: true })),
  logger: { level: "warn", log: (_, message) => void warnings.push(message) },
});

test.failing("Prisma on MySQL: of concurrent updates to one version, one wins", async () => {
  const { headers } = await signUp(auth);
  const { ticket } = await auth.api.createHelpdeskCustomerTicket({
    body: { subject: "S", body: "B" },
    headers,
  });
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, (_, index) =>
      auth.api.updateHelpdeskTicket({
        body: { ticketId: ticket.id, subject: `Edit ${index}`, expectedVersion: 1 },
        headers,
      }),
    ),
  );
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
});

test("Prisma on MySQL: the plugin warns about it", async () => {
  await auth.$context;
  expect(warnings.join()).toContain("Prisma on MySQL");
});
