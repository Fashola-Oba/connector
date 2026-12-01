import { randomBytes } from "node:crypto";
import { createPool, type Pool } from "../../src/db/pool.js";
import { migrate } from "../../src/db/migrate.js";

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

// each caller gets its own schema, so test files never see each other's rows
export async function createTestDb(): Promise<{ pool: Pool; cleanup: () => Promise<void> }> {
  const schema = `t_${randomBytes(6).toString("hex")}`;
  const admin = createPool(TEST_DATABASE_URL!);
  await admin.query(`create schema ${schema}`);
  const pool = createPool(TEST_DATABASE_URL!, { schema });
  await migrate(pool);
  return {
    pool,
    cleanup: async () => {
      await pool.end();
      await admin.query(`drop schema ${schema} cascade`);
      await admin.end();
    },
  };
}
