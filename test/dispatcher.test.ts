import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DeferError, PermanentError, createDispatcher, type Handler } from "../src/events/dispatcher.js";
import { TEST_DATABASE_URL, createTestDb } from "./helpers/db.js";

describe.skipIf(!TEST_DATABASE_URL)("dispatcher", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.cleanup();
  });
  beforeEach(async () => {
    await db.pool.query("delete from exceptions");
    await db.pool.query("delete from webhook_events");
  });

  const add = async (entity: string, action: string, payload: object = {}) =>
    Number((await db.pool.query("insert into webhook_events (dedupe_key, entity, action, payload) values ($1, $2, $3, $4) returning id", [randomUUID(), entity, action, JSON.stringify(payload)])).rows[0].id);
  const row = async (id: number) => (await db.pool.query("select * from webhook_events where id = $1", [id])).rows[0];
  const exceptions = async () => (await db.pool.query("select kind, status, event_id from exceptions order by id")).rows;
  const make = (handlers: Record<string, Handler>, extra = {}) =>
    createDispatcher({ pool: db.pool, handlers, backoffSeconds: 0, ...extra });

  it("runs handlers in event order and closes each event", async () => {
    const seen: number[] = [];
    const a = await add("LOAN", "APPROVE");
    const b = await add("LOAN", "APPROVE");
    const d = make({ "LOAN:APPROVE": async (ev) => void seen.push(ev.id) });
    expect(await d.drain()).toBe(2);
    expect(seen).toEqual([a, b]);
    expect((await row(a)).processed_at).not.toBeNull();
    expect((await row(b)).error).toBeNull();
  });

  it("hands the handler the stored payload", async () => {
    await add("LOAN", "APPROVE", { response: { loanId: 9 } });
    const handler = vi.fn<Handler>(async () => {});
    await make({ "LOAN:APPROVE": handler }).drain();
    expect(handler.mock.calls[0]![0]).toMatchObject({ entity: "LOAN", action: "APPROVE", attempts: 1, payload: { response: { loanId: 9 } } });
  });

  it("closes events nobody handles without complaint", async () => {
    const id = await add("LOAN", "WRITEOFF");
    await make({}).drain();
    expect((await row(id)).processed_at).not.toBeNull();
    expect(await exceptions()).toEqual([]);
  });

  it("does not touch a closed event again", async () => {
    await add("LOAN", "APPROVE");
    const handler = vi.fn(async () => {});
    const d = make({ "LOAN:APPROVE": handler });
    await d.drain();
    expect(await d.drain()).toBe(0);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("retries a failing handler until it works", async () => {
    const id = await add("LOAN", "APPROVE");
    const handler = vi.fn().mockRejectedValueOnce(new Error("fineract down")).mockResolvedValueOnce(undefined);
    await make({ "LOAN:APPROVE": handler }).drain();
    expect(handler).toHaveBeenCalledTimes(2);
    const r = await row(id);
    expect(r.attempts).toBe(2);
    expect(r.processed_at).not.toBeNull();
    expect(r.error).toBeNull();
  });

  it("gives up after the attempt limit, keeps the event open and raises one exception", async () => {
    const id = await add("LOAN", "APPROVE");
    const handler = vi.fn().mockRejectedValue(new Error("still down"));
    const d = make({ "LOAN:APPROVE": handler }, { maxAttempts: 3 });
    await d.drain();
    await d.drain();
    expect(handler).toHaveBeenCalledTimes(3);
    const r = await row(id);
    expect(r.attempts).toBe(3);
    expect(r.processed_at).toBeNull();
    expect(r.error).toBe("still down");
    expect(await exceptions()).toEqual([{ kind: "event_failed", status: "open", event_id: String(id) }]);
  });

  it("lets later events through while a failed one waits to retry", async () => {
    const first = await add("LOAN", "APPROVE");
    const second = await add("LOAN", "DISBURSE");
    const done: number[] = [];
    const d = make(
      {
        "LOAN:APPROVE": async () => {
          throw new Error("nope");
        },
        "LOAN:DISBURSE": async (ev) => void done.push(ev.id),
      },
      { backoffSeconds: 60 },
    );
    await d.drain();
    expect(done).toEqual([second]);
    const r = await row(first);
    expect(r.processed_at).toBeNull();
    expect(new Date(r.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 30_000);
  });

  it("turns a permanent error into an exception and closes the event", async () => {
    const id = await add("LOAN", "APPROVE");
    const handler = vi.fn(async () => {
      throw new PermanentError("no such loan", "loan_not_found", 12);
    });
    await make({ "LOAN:APPROVE": handler }).drain();
    expect(handler).toHaveBeenCalledTimes(1);
    expect((await row(id)).processed_at).not.toBeNull();
    const { rows } = await db.pool.query("select kind, fineract_loan_id, detail from exceptions");
    expect(rows).toEqual([{ kind: "loan_not_found", fineract_loan_id: "12", detail: { message: "no such loan" } }]);
  });

  it("parks a deferred event without using up its attempts or raising anything", async () => {
    const id = await add("LOAN", "DISBURSE");
    const handler = vi.fn(async () => {
      throw new DeferError("borrower not ready", 600);
    });
    const d = make({ "LOAN:DISBURSE": handler }, { maxAttempts: 2 });
    await d.drain();
    await d.drain();
    expect(handler).toHaveBeenCalledTimes(1);
    const r = await row(id);
    expect(r.attempts).toBe(0);
    expect(r.processed_at).toBeNull();
    expect(r.error).toBe("borrower not ready");
    expect(new Date(r.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 500_000);
    expect(await exceptions()).toEqual([]);
  });

  it("shares one pass between overlapping drains", async () => {
    await add("LOAN", "APPROVE");
    await add("LOAN", "APPROVE");
    const handler = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    const d = make({ "LOAN:APPROVE": handler });
    const [x, y] = await Promise.all([d.drain(), d.drain()]);
    expect(x).toBe(2);
    expect(y).toBe(2);
    expect(handler).toHaveBeenCalledTimes(2);
  });
});
