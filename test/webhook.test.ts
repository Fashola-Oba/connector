import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { dedupeKey, safeEqual } from "../src/webhooks/fineract.js";
import { TEST_DATABASE_URL, createTestDb } from "./helpers/db.js";

const SECRET = "test-secret-0123456789";

interface Fixture {
  headers: Record<string, string>;
  body: string;
}
const fixture = (name: string): Fixture =>
  JSON.parse(readFileSync(new URL(`./fixtures/fineract/${name}.json`, import.meta.url), "utf8"));

describe("helpers", () => {
  it("compares secrets without caring about length", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
    expect(safeEqual("", "abc")).toBe(false);
  });

  it("derives a stable key from the exact bytes", () => {
    const k = dedupeKey("LOAN", "APPROVE", "default", "{}");
    expect(k).toMatch(/^[0-9a-f]{64}$/);
    expect(dedupeKey("LOAN", "APPROVE", "default", "{}")).toBe(k);
    expect(dedupeKey("LOAN", "APPROVE", "default", "{} ")).not.toBe(k);
    expect(dedupeKey("LOAN", "DISBURSE", "default", "{}")).not.toBe(k);
  });
});

describe.skipIf(!TEST_DATABASE_URL)("fineract webhook", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    db = await createTestDb();
    app = buildApp({ webhook: { pool: db.pool, secret: SECRET, tenant: "default" } });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    await db.cleanup();
  });
  beforeEach(async () => {
    await db.pool.query("delete from webhook_events");
  });

  const send = (f: Fixture, url = `/webhooks/fineract/${SECRET}/`, headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url, headers: { ...f.headers, ...headers }, payload: f.body });
  const count = async () => Number((await db.pool.query("select count(*) from webhook_events")).rows[0].count);

  it("stores a real approve event as sent by fineract", async () => {
    const res = await send(fixture("approve"));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: "accepted" });
    const { rows } = await db.pool.query("select entity, action, payload, processed_at from webhook_events");
    expect(rows).toHaveLength(1);
    expect(rows[0].entity).toBe("LOAN");
    expect(rows[0].action).toBe("APPROVE");
    expect(rows[0].payload.response.loanId).toBeGreaterThan(0);
    expect(rows[0].processed_at).toBeNull();
  });

  it("accepts the url with or without the trailing slash", async () => {
    expect((await send(fixture("disburse"), `/webhooks/fineract/${SECRET}`)).statusCode).toBe(200);
    expect((await send(fixture("repayment"), `/webhooks/fineract/${SECRET}/`)).statusCode).toBe(200);
    expect(await count()).toBe(2);
  });

  it("stores each kind of event fineract sends", async () => {
    for (const n of ["approve", "disburse", "repayment", "writeoff"]) {
      expect((await send(fixture(n))).statusCode).toBe(200);
    }
    const { rows } = await db.pool.query("select action from webhook_events order by id");
    expect(rows.map((r) => r.action)).toEqual(["APPROVE", "DISBURSE", "REPAYMENT", "WRITEOFF"]);
  });

  it("takes a repayment whether or not fineract included a response", async () => {
    expect((await send(fixture("repayment"))).statusCode).toBe(200);
    expect((await send(fixture("repayment-with-response"))).statusCode).toBe(200);
    const { rows } = await db.pool.query("select payload ? 'response' as has_response from webhook_events order by id");
    expect(rows.map((r) => r.has_response)).toEqual([false, true]);
  });

  it("ignores a replay of the same event", async () => {
    const f = fixture("disburse");
    expect((await send(f)).json()).toEqual({ status: "accepted" });
    expect((await send(f)).json()).toEqual({ status: "duplicate" });
    expect(await count()).toBe(1);
  });

  it("rejects a wrong secret and stores nothing", async () => {
    const res = await send(fixture("approve"), "/webhooks/fineract/not-the-secret-at-all/");
    expect(res.statusCode).toBe(401);
    expect(await count()).toBe(0);
  });

  it("rejects another tenant", async () => {
    const res = await send(fixture("approve"), undefined, { "fineract-platform-tenantid": "other" });
    expect(res.statusCode).toBe(400);
    expect(await count()).toBe(0);
  });

  it("rejects a body that is not json", async () => {
    const res = await send({ headers: fixture("approve").headers, body: "<html>" });
    expect(res.statusCode).toBe(400);
    expect(await count()).toBe(0);
  });

  it("rejects a request missing the entity or action", async () => {
    const f = fixture("approve");
    const headers = { ...f.headers };
    delete headers["x-fineract-action"];
    const res = await send({ headers, body: f.body });
    expect(res.statusCode).toBe(400);
    expect(await count()).toBe(0);
  });

  it("only takes POST", async () => {
    const res = await app.inject({ method: "GET", url: `/webhooks/fineract/${SECRET}/` });
    expect(res.statusCode).toBe(404);
  });
});
