import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "../db/pool.js";

export interface WebhookOptions {
  pool: Pool;
  /** the token Fineract has in its payload URL */
  secret: string;
  tenant: string;
  /** called after a new event is stored, to start processing without waiting for the timer */
  onAccepted?: () => void;
}

// compare digests so the length of the secret does not leak through timing
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function dedupeKey(entity: string, action: string, tenant: string, raw: string): string {
  return createHash("sha256").update(`${entity}\n${action}\n${tenant}\n${raw}`).digest("hex");
}

const header = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * Fineract's Web hook has no signature option and only accepts a payload URL ending in a slash,
 * so the secret rides in the path: /webhooks/fineract/<secret>/
 */
export async function fineractWebhook(app: FastifyInstance, opts: WebhookOptions) {
  // keep the exact bytes, they feed the dedupe hash
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => done(null, body));

  app.post<{ Params: { token: string }; Body: string }>("/webhooks/fineract/:token", async (req, reply) => {
    if (!safeEqual(req.params.token, opts.secret)) return reply.code(401).send({ error: "unauthorized" });

    const tenant = header(req.headers["fineract-platform-tenantid"]);
    if (tenant !== opts.tenant) return reply.code(400).send({ error: "unexpected tenant" });

    const raw = typeof req.body === "string" ? req.body : "";
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return reply.code(400).send({ error: "body is not json" });
    }

    const entity = header(req.headers["x-fineract-entity"]);
    const action = header(req.headers["x-fineract-action"]);
    if (!entity || !action) return reply.code(400).send({ error: "missing entity or action header" });

    // stored before anything else happens, so a crash after this loses nothing
    const res = await opts.pool.query(
      `insert into webhook_events (dedupe_key, entity, action, payload)
       values ($1, $2, $3, $4)
       on conflict (dedupe_key) do nothing
       returning id`,
      [dedupeKey(entity, action, tenant, raw), entity, action, JSON.stringify(payload)],
    );
    if (res.rowCount === 0) return { status: "duplicate" };
    opts.onAccepted?.();
    return { status: "accepted" };
  });
}
