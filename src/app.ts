import Fastify from "fastify";
import type { Pool } from "./db/pool.js";
import { fineractWebhook } from "./webhooks/fineract.js";

export interface AppOptions {
  webhook?: { pool: Pool; secret: string; tenant: string; onAccepted?: () => void };
}

export function buildApp(opts: AppOptions = {}) {
  const app = Fastify({
    logger: process.env.NODE_ENV !== "test",
    // Fineract posts to the url with a trailing slash
    routerOptions: { ignoreTrailingSlash: true },
  });

  app.get("/health", async () => ({ status: "ok" }));

  if (opts.webhook) app.register(fineractWebhook, opts.webhook);

  return app;
}
