import { expect, test } from "bun:test";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { drizzle as mysql } from "drizzle-orm/mysql2";
import { drizzle as postgres } from "drizzle-orm/node-postgres";
import { createPool } from "mysql2/promise";
import { Pool } from "pg";
import { integrationSuite } from "../integration-suite.js";
import { organizationSuite } from "../organization-suite.js";
import * as mysqlSchema from "./generated/drizzle-mysql.js";
import * as pgSchema from "./generated/drizzle-pg.js";

// Run by scripts/orm.sh, which generates the schemas and creates the tables.
const pool = new Pool({ connectionString: process.env.DRIZZLE_PG_URL });
for (const suite of [integrationSuite, organizationSuite])
  suite(
    "Drizzle on PostgreSQL",
    drizzleAdapter(postgres(pool, { schema: pgSchema }), {
      provider: "pg",
      schema: pgSchema,
      transaction: true,
    }),
  );

const mysqlPool = createPool({ uri: process.env.DRIZZLE_MYSQL_URL });
for (const suite of [integrationSuite, organizationSuite])
  suite(
    "Drizzle on MySQL",
    drizzleAdapter(mysql(mysqlPool, { schema: mysqlSchema, mode: "default" }), {
      provider: "mysql",
      schema: mysqlSchema,
      transaction: true,
    }),
  );

test("the generated schemas give `helpdeskContact.version` a default", async () => {
  // Another version of the plugin, or SQL, may insert a contact without it.
  const where =
    "WHERE table_name IN ('helpdeskContact', 'helpdesk_contact') AND column_name = 'version'";
  const { rows } = await pool.query(
    `SELECT column_default AS value FROM information_schema.columns ${where}`,
  );
  expect(rows).toEqual([{ value: "0" }]);
  const [found] = await mysqlPool.query(
    `SELECT COLUMN_DEFAULT AS value FROM information_schema.columns ${where} AND table_schema = DATABASE()`,
  );
  expect(found).toEqual([{ value: "0" }] as never);
});
