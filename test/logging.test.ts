import { Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { redactUrl } from "../src/logging.js";
import { TEST_DATABASE_URL, createTestDb } from "./helpers/db.js";

describe("redactUrl", () => {
  it("hides the secret in the webhook path, with or without the trailing slash", () => {
    expect(redactUrl("/webhooks/fineract/s3cr3t-token-value/")).toBe("/webhooks/fineract/[redacted]/");
    expect(redactUrl("/webhooks/fineract/s3cr3t-token-value")).toBe("/webhooks/fineract/[redacted]");
  });

  it("hides a wrong guess just the same", () => {
    expect(redactUrl("/webhooks/fineract/not-the-secret")).toBe("/webhooks/fineract/[redacted]");
  });

  it("keeps a query string out of the way and leaves other urls alone", () => {
    expect(redactUrl("/webhooks/fineract/abc?x=1")).toBe("/webhooks/fineract/[redacted]?x=1");
    expect(redactUrl("/health")).toBe("/health");
    expect(redactUrl("/other/webhooks/fineract/abc")).toBe("/other/webhooks/fineract/abc");
  });
});

describe.skipIf(!TEST_DATABASE_URL)("request logs", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.cleanup();
  });

  it("never contain the webhook secret, for a good request or a bad one", async () => {
    const SECRET = "log-test-secret-0123456789";
    let out = "";
    const logStream = new Writable({
      write(chunk, _enc, cb) {
        out += chunk.toString();
        cb();
      },
    });
    const app = buildApp({ logStream, webhook: { pool: db.pool, secret: SECRET, tenant: "default" } });
    await app.ready();

    const headers = { "x-fineract-entity": "LOAN", "x-fineract-action": "APPROVE", "fineract-platform-tenantid": "default", "content-type": "application/json" };
    await app.inject({ method: "POST", url: `/webhooks/fineract/${SECRET}/`, headers, payload: "{}" });
    await app.inject({ method: "POST", url: "/webhooks/fineract/a-wrong-guess-here/", headers, payload: "{}" });
    await app.close();

    expect(out).toContain("incoming request");
    expect(out).toContain("[redacted]");
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain("a-wrong-guess-here");
  });
});
