import { existsSync } from "node:fs";
import { buildApp } from "./app.js";
import { ConfigError, describeConfig, loadConfig } from "./config.js";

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

const app = buildApp();
app.log.info(describeConfig(config), "starting kopesha connector");

app.listen({ port: config.port, host: "0.0.0.0" }).catch((err) => {
  app.log.error(err);
  process.exit(1);
});
