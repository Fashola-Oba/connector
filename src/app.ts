import type { Writable } from "node:stream";
import Fastify from "fastify";
import type { Pool } from "./db/pool.js";
import { reqSerializer } from "./logging.js";
import { fineractWebhook } from "./webhooks/fineract.js";

export interface AppOptions {
  /** send logs here instead of stdout, for tests */
  logStream?: Writable;
  webhook?: { pool: Pool; secret: string; tenant: string; onAccepted?: () => void };
}

export function buildApp(opts: AppOptions = {}) {
  const app = Fastify({
    logger:
      opts.logStream || process.env.NODE_ENV !== "test"
        ? { serializers: { req: reqSerializer }, ...(opts.logStream ? { stream: opts.logStream } : {}) }
        : false,
    // Fineract posts to the url with a trailing slash
    routerOptions: { ignoreTrailingSlash: true },
  });

  app.get("/health", async () => ({ status: "ok" }));

  if (opts.webhook) app.register(fineractWebhook, opts.webhook);

  return app;
}
