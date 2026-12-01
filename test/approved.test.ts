import { readFileSync } from "node:fs";
import { FineractError } from "@kopesha/fineract";
import { Asset, Keypair, decodeMuxed } from "@kopesha/stellar";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { PermanentError, type StoredEvent } from "../src/events/dispatcher.js";
import { createApprovedHandler } from "../src/handlers/approved.js";
import type { LoanDeps } from "../src/loans.js";
import { TEST_DATABASE_URL, createTestDb } from "./helpers/db.js";

// the body Fineract really sent for an approval, loan id 3
const approveBody = JSON.parse(JSON.parse(readFileSync(new URL("./fixtures/fineract/approve.json", import.meta.url), "utf8")).body);
const LOAN = approveBody.response.loanId as number;

const treasury = Keypair.random().publicKey();
const usdc = new Asset("USDC", Keypair.random().publicKey());
const borrower = Keypair.random().publicKey();

const account = (withTrust: boolean) =>
  ({ balances: [{ asset_type: "native", balance: "10" }, ...(withTrust ? [{ asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: usdc.getIssuer(), balance: "0.0000000" }] : [])] }) as never;

describe.skipIf(!TEST_DATABASE_URL)("approved handler", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.cleanup();
  });
  beforeEach(async () => {
    await db.pool.query("delete from exceptions");
    await db.pool.query("delete from loans");
    await db.pool.query("delete from webhook_events");
  });

  function setup(over: Partial<{ address: string | null; currency: string; trust: boolean; accountMissing: boolean }> = {}) {
    const o = { address: borrower as string | null, currency: "USD", trust: true, accountMissing: false, ...over };
    const fineract = {
      getLoan: vi.fn(async (id: number) => ({ id, clientId: 1, currency: { code: o.currency }, principal: 100, approvedPrincipal: 90 })),
      getDatatableRow: vi.fn(async () => (o.address === null ? undefined : { stellar_address: o.address })),
      addLoanNote: vi.fn(async () => ({ resourceId: 1 })),
    };
    const stellar = {
      loadAccount: vi.fn(async () => {
        if (o.accountMissing) throw { response: { status: 404 } };
        return account(o.trust);
      }),
    };
    const deps = { pool: db.pool, fineract, stellar, treasury, usdc, currency: "USD", addressTable: "stellar_client" } as unknown as LoanDeps;
    return { fineract, stellar, deps, handler: createApprovedHandler(deps), o };
  }

  const event = async (payload: object = approveBody): Promise<StoredEvent> => {
    const { rows } = await db.pool.query("insert into webhook_events (dedupe_key, entity, action, payload) values ($1, 'LOAN', 'APPROVE', $2) returning id", [randomUUID(), JSON.stringify(payload)]);
    return { id: Number(rows[0].id), entity: "LOAN", action: "APPROVE", attempts: 1, payload };
  };
  const loans = async () => (await db.pool.query("select * from loans")).rows;
  const open = async () => (await db.pool.query("select kind, detail from exceptions where status = 'open' order by id")).rows;

  it("gives an approved loan its own muxed repayment address on the treasury", async () => {
    const { handler } = setup();
    await handler(await event());
    const [loan] = await loans();
    expect(loan.fineract_loan_id).toBe(String(LOAN));
    expect(loan.status).toBe("approved");
    expect(loan.borrower_address).toBe(borrower);
    expect(Number(loan.principal)).toBe(90);
    expect(decodeMuxed(loan.muxed_address)).toEqual({ baseAccount: treasury, id: BigInt(LOAN) });
    expect(await open()).toEqual([]);
  });

  it("writes the repayment address back to the Fineract loan", async () => {
    const { handler, fineract } = setup();
    await handler(await event());
    const [loan] = await loans();
    expect(fineract.addLoanNote).toHaveBeenCalledTimes(1);
    expect(fineract.addLoanNote).toHaveBeenCalledWith(LOAN, expect.stringContaining(loan.muxed_address));
    expect(loan.repayment_note_posted_at).not.toBeNull();
  });

  it("does nothing new when the same approval is handled again", async () => {
    const { handler, fineract } = setup();
    await handler(await event());
    await handler(await event({ ...approveBody, replay: 1 }));
    expect(await loans()).toHaveLength(1);
    expect(fineract.addLoanNote).toHaveBeenCalledTimes(1);
    expect(fineract.getLoan).toHaveBeenCalledTimes(1);
  });

  it("posts the note on retry if it failed the first time, without a second loan row", async () => {
    const { handler, fineract } = setup();
    fineract.addLoanNote.mockRejectedValueOnce(new Error("fineract hiccup"));
    await expect(handler(await event())).rejects.toThrow("hiccup");
    expect((await loans())[0].repayment_note_posted_at).toBeNull();
    await handler(await event());
    expect(await loans()).toHaveLength(1);
    expect(fineract.addLoanNote).toHaveBeenCalledTimes(2);
    expect((await loans())[0].repayment_note_posted_at).not.toBeNull();
  });

  it("raises an exception and stores no loan when the borrower has no stellar address", async () => {
    const { handler, fineract } = setup({ address: null });
    await handler(await event());
    expect(await loans()).toEqual([]);
    expect((await open()).map((e) => e.kind)).toEqual(["borrower_no_stellar_address"]);
    expect(fineract.addLoanNote).not.toHaveBeenCalled();
  });

  it("clears that exception once the address is added and the event is handled again", async () => {
    const first = setup({ address: null });
    await first.handler(await event());
    const second = setup();
    await second.handler(await event());
    expect(await open()).toEqual([]);
    expect(await loans()).toHaveLength(1);
  });

  it("rejects an address that is not a stellar key", async () => {
    const { handler } = setup({ address: "G-not-a-key" });
    await handler(await event());
    expect(await loans()).toEqual([]);
    expect((await open()).map((e) => e.kind)).toEqual(["borrower_address_invalid"]);
  });

  it("refuses a loan in another currency", async () => {
    const { handler } = setup({ currency: "KES" });
    await handler(await event());
    expect(await loans()).toEqual([]);
    expect((await open())[0]).toMatchObject({ kind: "unsupported_currency", detail: { expected: "USD", got: "KES" } });
  });

  it("keeps the loan but flags a borrower who has not added the USDC trustline", async () => {
    const { handler } = setup({ trust: false });
    await handler(await event());
    expect(await loans()).toHaveLength(1);
    expect((await open())[0]).toMatchObject({ kind: "borrower_not_ready", detail: { reason: "no_trustline" } });
  });

  it("flags a borrower whose account does not exist yet", async () => {
    const { handler } = setup({ accountMissing: true });
    await handler(await event());
    expect((await open())[0]).toMatchObject({ kind: "borrower_not_ready", detail: { reason: "account_missing" } });
  });

  it("clears the not-ready flag once the borrower has the trustline", async () => {
    await setup({ trust: false }).handler(await event());
    expect(await open()).toHaveLength(1);
    await setup({ trust: true }).handler(await event());
    expect(await open()).toEqual([]);
  });

  it("does not stack the same exception on a replay", async () => {
    const { handler } = setup({ trust: false });
    await handler(await event());
    await handler(await event());
    expect(await open()).toHaveLength(1);
  });

  it("treats an event with no loan id as unreadable and not worth retrying", async () => {
    const { handler } = setup();
    await expect(handler(await event({ entityName: "LOAN" }))).rejects.toMatchObject({ kind: "event_unreadable" });
    await expect(handler(await event({ entityName: "LOAN" }))).rejects.toBeInstanceOf(PermanentError);
  });

  it("treats a loan Fineract has never heard of as permanent", async () => {
    const { handler, fineract } = setup();
    fineract.getLoan.mockRejectedValueOnce(new FineractError(404, "not found"));
    await expect(handler(await event())).rejects.toMatchObject({ kind: "loan_not_found", fineractLoanId: LOAN });
  });

  it("lets other Fineract failures through so the dispatcher retries them", async () => {
    const { handler, fineract } = setup();
    fineract.getLoan.mockRejectedValueOnce(new FineractError(503, "unavailable"));
    const err = await handler(await event()).catch((e) => e);
    expect(err).toBeInstanceOf(FineractError);
    expect(err).not.toBeInstanceOf(PermanentError);
  });
});
