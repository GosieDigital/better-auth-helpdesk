import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { drizzle as mysql } from "drizzle-orm/mysql2";
import { drizzle as postgres } from "drizzle-orm/node-postgres";
import { createPool } from "mysql2/promise";
import { Pool } from "pg";
import { upgradeStep } from "./step.js";

// Run twice by scripts/upgrade.sh, each time with the schema of that version.
const version = process.env.UPGRADE_STEP === "before" ? "published" : "current";
const pgSchema = await import(`./generated/${version}-pg.ts`);
const mysqlSchema = await import(`./generated/${version}-mysql.ts`);

const pool = new Pool({ connectionString: process.env.DRIZZLE_PG_URL });
upgradeStep("Drizzle on PostgreSQL", () =>
  drizzleAdapter(postgres(pool, { schema: pgSchema }), {
    provider: "pg",
    schema: pgSchema,
    transaction: true,
  }),
);
const mysqlPool = createPool({ uri: process.env.DRIZZLE_MYSQL_URL });
upgradeStep("Drizzle on MySQL", () =>
  drizzleAdapter(mysql(mysqlPool, { schema: mysqlSchema, mode: "default" }), {
    provider: "mysql",
    schema: mysqlSchema,
    transaction: true,
  }),
);
