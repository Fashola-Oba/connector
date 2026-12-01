import type { HookPayload } from "@kopesha/fineract";
import type { Pool } from "../db/pool.js";
import { raiseException } from "../exceptions.js";

export interface StoredEvent {
  id: number;
  entity: string;
  action: string;
  payload: HookPayload;
  attempts: number;
}

export type Handler = (event: StoredEvent) => Promise<void>;

/** Throw this when retrying cannot help, the event is recorded as an exception and closed. */
export class PermanentError extends Error {
  constructor(
    message: string,
    public readonly kind = "event_failed",
    public readonly fineractLoanId?: number,
  ) {
    super(message);
    this.name = "PermanentError";
  }
}

/**
 * Throw this when the work cannot happen yet but nothing is wrong with the event, for example a
 * borrower who has not set up their wallet. The event waits and its attempts are not used up.
 */
export class DeferError extends Error {
  constructor(
    message: string,
    public readonly seconds = 300,
  ) {
    super(message);
    this.name = "DeferError";
  }
}

export interface DispatcherOptions {
  pool: Pool;
  /** keyed "ENTITY:ACTION", events with no handler are closed without doing anything */
  handlers: Record<string, Handler>;
  maxAttempts?: number;
  /** seconds, multiplied by attempts squared */
  backoffSeconds?: number;
  log?: (msg: string, extra?: object) => void;
}

export function createDispatcher(opts: DispatcherOptions) {
  const maxAttempts = opts.maxAttempts ?? 5;
  const backoff = opts.backoffSeconds ?? 5;
  const log = opts.log ?? (() => {});
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<number> | undefined;

  // takes one due event and counts the attempt before any work happens
  async function claim(): Promise<StoredEvent | undefined> {
    const { rows } = await opts.pool.query(
      `update webhook_events set attempts = attempts + 1
       where id = (
         select id from webhook_events
         where processed_at is null and attempts < $1 and next_attempt_at <= now()
         order by id limit 1 for update skip locked)
       returning id, entity, action, payload, attempts`,
      [maxAttempts],
    );
    const r = rows[0];
    // pg hands bigint back as a string
    return r && { ...r, id: Number(r.id) };
  }

  async function finish(id: number, error: string | null) {
    await opts.pool.query("update webhook_events set processed_at = now(), error = $2 where id = $1", [id, error]);
  }

  async function processOne(ev: StoredEvent) {
    const handler = opts.handlers[`${ev.entity}:${ev.action}`];
    if (!handler) return finish(ev.id, null);
    try {
      await handler(ev);
      await finish(ev.id, null);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (e instanceof PermanentError) {
        await raiseException(opts.pool, { kind: e.kind, fineractLoanId: e.fineractLoanId, eventId: ev.id, detail: { message } });
        await finish(ev.id, message);
        return;
      }
      if (e instanceof DeferError) {
        await opts.pool.query(
          `update webhook_events
           set attempts = greatest(attempts - 1, 0), error = $2, next_attempt_at = now() + make_interval(secs => $3)
           where id = $1`,
          [ev.id, message, e.seconds],
        );
        return;
      }
      log("event handler failed", { id: ev.id, attempt: ev.attempts, message });
      await opts.pool.query(
        `update webhook_events set error = $2, next_attempt_at = now() + make_interval(secs => $3) where id = $1`,
        [ev.id, message, backoff * ev.attempts * ev.attempts],
      );
      if (ev.attempts >= maxAttempts) {
        await raiseException(opts.pool, { kind: "event_failed", eventId: ev.id, detail: { message, attempts: ev.attempts } });
      }
    }
  }

  /** Works through everything that is due. Returns how many events it touched. */
  function drain(): Promise<number> {
    // one pass at a time, a second caller just waits for the one in flight
    running ??= (async () => {
      let n = 0;
      for (let ev = await claim(); ev; ev = await claim()) {
        await processOne(ev);
        n++;
      }
      return n;
    })().finally(() => {
      running = undefined;
    });
    return running;
  }

  return {
    drain,
    start(intervalMs = 2000) {
      timer = setInterval(() => void drain().catch((e) => log("drain failed", { message: String(e) })), intervalMs);
    },
    async stop() {
      if (timer) clearInterval(timer);
      await running;
    },
  };
}

export type Dispatcher = ReturnType<typeof createDispatcher>;
