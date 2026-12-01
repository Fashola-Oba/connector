import { existsSync } from "node:fs";
import { buildApp } from "./app.js";
import { ConfigError, describeConfig, loadConfig } from "./config.js";
import { migrate } from "./db/migrate.js";
import { createPool } from "./db/pool.js";

if (existsSync(".env")) process.loadEnvFile(".env");

let config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}

const pool = createPool(config.databaseUrl);
await migrate(pool);

const app = buildApp({
  webhook: { pool, secret: config.webhookSecret, tenant: config.fineract.tenant },
});
app.addHook("onClose", async () => {
  await pool.end();
});
app.log.info(describeConfig(config), "starting kopesha connector");

app.listen({ port: config.port, host: "0.0.0.0" }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
