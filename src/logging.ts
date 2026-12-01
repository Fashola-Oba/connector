import type { FastifyRequest } from "fastify";

const WEBHOOK_PATH = /^(\/webhooks\/fineract\/)[^/?#]+/;

/** The webhook secret is a path segment, so it must never reach a log line. */
export function redactUrl(url: string): string {
  return url.replace(WEBHOOK_PATH, "$1[redacted]");
}

// what gets logged for a request, with the url cleaned
export const reqSerializer = (req: FastifyRequest) => ({
  method: req.method,
  url: redactUrl(req.url),
  host: req.host,
  remoteAddress: req.ip,
});
