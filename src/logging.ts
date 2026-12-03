import type { FastifyRequest } from "fastify";

const WEBHOOK_PATH = /^(\/webhooks\/fineract\/)[^/?#]+/;

/**
 * The webhook secret is a path segment, so it must never reach a log line. The expected position is
 * covered, and so is the secret itself anywhere in the url, which happens when a proxy adds a prefix.
 */
export function redactUrl(url: string, secret?: string): string {
  const cleaned = url.replace(WEBHOOK_PATH, "$1[redacted]");
  return secret ? cleaned.split(secret).join("[redacted]") : cleaned;
}

// what gets logged for a request, with the url cleaned
export const makeReqSerializer = (secret?: string) => (req: FastifyRequest) => ({
  method: req.method,
  url: redactUrl(req.url, secret),
  host: req.host,
  remoteAddress: req.ip,
});
