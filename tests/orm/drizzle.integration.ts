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
