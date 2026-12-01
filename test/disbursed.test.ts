import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  Account,
  Asset,
  Keypair,
  StellarSubmitUncertainError,
  StellarTxError,
  TESTNET,
  parseTransaction,
  txHashHex,
} from "@kopesha/stellar";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DeferError, PermanentError, type StoredEvent } from "../src/events/dispatcher.js";
import { createDisbursedHandler } from "../src/handlers/disbursed.js";
import type { PayoutDeps } from "../src/payouts.js";
import { TEST_DATABASE_URL, createTestDb } from "./helpers/db.js";

// the body Fineract really sent for a disbursement: loan 3, transaction 7
const disburseBody = JSON.parse(JSON.parse(readFileSync(new URL("./fixtures/fineract/disburse.json", import.meta.url), "utf8")).body);
const LOAN = disburseBody.response.loanId as number;
const TXN = disburseBody.response.subResourceId as number;

const treasuryKey = Keypair.random();
const treasury = treasuryKey.publicKey();
const usdc = new Asset("USDC", Keypair.random().publicKey());
const borrower = Keypair.random().publicKey();

const borrowerAccount = (trust: boolean) =>
  ({ balances: [{ asset_type: "native", balance: "10" }, ...(trust ? [{ asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: usdc.getIssuer(), balance: "0.0000000" }] : [])] }) as never;

describe.skipIf(!TEST_DATABASE_URL)("disbursed handler", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.cleanup();
  });
  beforeEach(async () => {
    for (const t of ["exceptions", "payouts", "loans", "webhook_events"]) await db.pool.query(`delete from ${t}`);
  });

  function setup(over: Partial<{ trust: boolean; address: string | null; transactions: object[]; now: () => number; treasurySeq: string }> = {}) {
    const o = {
      trust: true,
      address: borrower as string | null,
      transactions: [{ id: TXN, type: { id: 1, code: "loanTransactionType.disbursement", value: "Disbursement", disbursement: true }, date: [2026, 12, 1], amount: 25 }],
      ...over,
    };
    const fineract = {
      getLoan: vi.fn(async (id: number, opts?: { associations?: string[] }) => ({
        id,
        clientId: 1,
        currency: { code: "USD" },
        principal: 25,
        ...(opts?.associations?.includes("transactions") ? { transactions: o.transactions } : {}),
      })),
      getDatatableRow: vi.fn(async () => (o.address === null ? undefined : { stellar_address: o.address })),
      addLoanNote: vi.fn(async () => ({ resourceId: 1 })),
    };
    const stellar = {
      baseFee: "1000",
      passphrase: TESTNET.passphrase,
      loadAccount: vi.fn(async (id: string) => (id === treasury ? new Account(id, o.treasurySeq ?? "10") : borrowerAccount(o.trust))),
      submit: vi.fn(async (tx: Parameters<typeof txHashHex>[0]) => ({ hash: txHashHex(tx), ledger: 555 })),
      lookupTransaction: vi.fn(async (): Promise<{ hash: string; ledger: number } | undefined> => undefined),
    };
    const deps = { pool: db.pool, fineract, stellar, treasury, treasuryKey, usdc, currency: "USD", addressTable: "stellar_client", now: o.now } as unknown as PayoutDeps;
    return { fineract, stellar, deps, handler: createDisbursedHandler(deps) };
  }

  const event = async (payload: object = disburseBody): Promise<StoredEvent> => {
    const { rows } = await db.pool.query("insert into webhook_events (dedupe_key, entity, action, payload) values ($1, 'LOAN', 'DISBURSE', $2) returning id", [randomUUID(), JSON.stringify(payload)]);
    return { id: Number(rows[0].id), entity: "LOAN", action: "DISBURSE", attempts: 1, payload };
  };
  const payouts = async () => (await db.pool.query("select * from payouts")).rows;
  const loan = async () => (await db.pool.query("select * from loans where fineract_loan_id = $1", [LOAN])).rows[0];
  const open = async () => (await db.pool.query("select kind, detail from exceptions where status = 'open' order by id")).rows;
  const notes = (f: { addLoanNote: { mock: { calls: unknown[][] } } }) => f.addLoanNote.mock.calls.map((c) => String(c[1]));

  it("pays the disbursed amount in USDC and records the transaction", async () => {
    const { handler, stellar, fineract } = setup();
    await handler(await event());

    expect(stellar.submit).toHaveBeenCalledTimes(1);
    const sent = stellar.submit.mock.calls[0]![0] as never;
    const [p] = await payouts();
    expect(p.status).toBe("confirmed");
    expect(p.ledger).toBe("555");
    expect(p.tx_hash).toBe(txHashHex(sent));
    expect(p.destination).toBe(borrower);
    expect(Number(p.amount)).toBe(25);
    expect(p.idempotency_key).toBe(`disburse:${LOAN}:${TXN}`);
    expect(p.attempts).toBe(1);
    expect((await loan()).status).toBe("disbursed");
    expect(await open()).toEqual([]);
    // the repayment address note and the payout note
    expect(notes(fineract).some((n) => n.includes(p.tx_hash))).toBe(true);
  });

  it("builds a real signed payment from the treasury to the borrower", async () => {
    const { handler } = setup();
    await handler(await event());
    const [p] = await payouts();
    const tx = parseTransaction(p.tx_xdr, TESTNET.passphrase);
    expect(tx.source).toBe(treasury);
    const op = tx.operations[0] as unknown as { destination: string; amount: string; asset: Asset };
    expect(op.destination).toBe(borrower);
    expect(op.amount).toBe("25.0000000");
    expect(op.asset.equals(usdc)).toBe(true);
    expect(tx.signatures).toHaveLength(1);
  });

  it("pays nothing more when the same disbursement is handled again", async () => {
    const { handler, stellar, fineract } = setup();
    await handler(await event());
    await handler(await event({ ...disburseBody, replay: true }));
    expect(stellar.submit).toHaveBeenCalledTimes(1);
    expect(await payouts()).toHaveLength(1);
    expect(notes(fineract).filter((n) => n.includes("paid out"))).toHaveLength(1);
  });

  it("resends the very same transaction if the first send could not be confirmed", async () => {
    const { handler, stellar } = setup();
    stellar.submit.mockRejectedValueOnce(new StellarSubmitUncertainError("h", 4, new Error("timeout")));
    await expect(handler(await event())).rejects.toBeInstanceOf(StellarSubmitUncertainError);
    const [stored] = await payouts();
    expect(stored.status).toBe("submitted");

    await handler(await event());
    expect(stellar.submit).toHaveBeenCalledTimes(2);
    expect(txHashHex(stellar.submit.mock.calls[1]![0] as never)).toBe(txHashHex(stellar.submit.mock.calls[0]![0] as never));
    const all = await payouts();
    expect(all).toHaveLength(1);
    expect(all[0].status).toBe("confirmed");
    expect(all[0].tx_hash).toBe(stored.tx_hash);
  });

  it("does not send again when the unconfirmed send turns out to have landed", async () => {
    const { handler, stellar } = setup();
    stellar.submit.mockRejectedValueOnce(new StellarSubmitUncertainError("h", 4, new Error("timeout")));
    await expect(handler(await event())).rejects.toBeInstanceOf(StellarSubmitUncertainError);
    const [stored] = await payouts();

    stellar.lookupTransaction.mockResolvedValueOnce({ hash: stored.tx_hash, ledger: 777 });
    await handler(await event());
    expect(stellar.submit).toHaveBeenCalledTimes(1);
    expect(stellar.lookupTransaction).toHaveBeenCalledWith(stored.tx_hash);
    expect((await payouts())[0]).toMatchObject({ status: "confirmed", ledger: "777" });
  });

  it("builds a new transaction only once the old one has expired unseen", async () => {
    const first = setup();
    first.stellar.submit.mockRejectedValueOnce(new StellarSubmitUncertainError("h", 4, new Error("timeout")));
    await expect(first.handler(await event())).rejects.toBeInstanceOf(StellarSubmitUncertainError);
    const [old] = await payouts();

    // ten minutes later the 5 minute transaction can never land
    // the network has moved on too, other payments used up sequence numbers
    const later = setup({ now: () => Date.now() + 10 * 60_000, treasurySeq: "20" });
    await later.handler(await event());
    const all = await payouts();
    expect(all).toHaveLength(1);
    expect(all[0].status).toBe("confirmed");
    expect(all[0].tx_hash).not.toBe(old.tx_hash);
    expect(all[0].attempts).toBe(2);
    expect(later.stellar.submit).toHaveBeenCalledTimes(1);
  });

  it("holds back, without paying, while the borrower cannot receive USDC", async () => {
    const { handler, stellar } = setup({ trust: false });
    await expect(handler(await event())).rejects.toBeInstanceOf(DeferError);
    expect(stellar.submit).not.toHaveBeenCalled();
    expect(await payouts()).toEqual([]);
    expect((await open())[0]).toMatchObject({ kind: "borrower_not_ready", detail: { reason: "no_trustline" } });
    expect((await loan()).status).toBe("approved");
  });

  it("pays once the borrower is ready and clears the flag", async () => {
    await expect(setup({ trust: false }).handler(await event())).rejects.toBeInstanceOf(DeferError);
    const ready = setup({ trust: true });
    await ready.handler(await event());
    expect(ready.stellar.submit).toHaveBeenCalledTimes(1);
    expect(await open()).toEqual([]);
  });

  it("holds back when the loan has no borrower address to pay", async () => {
    const { handler, stellar } = setup({ address: null });
    await expect(handler(await event())).rejects.toBeInstanceOf(DeferError);
    expect(stellar.submit).not.toHaveBeenCalled();
    expect((await open()).map((e) => e.kind)).toEqual(["borrower_no_stellar_address"]);
  });

  it("records a rejected payout, then pays with a fresh transaction on the next try", async () => {
    const { handler, stellar } = setup();
    stellar.submit.mockRejectedValueOnce(new StellarTxError("tx rejected: op_underfunded", { transaction: "tx_failed", operations: ["op_underfunded"] }, "deadbeef"));
    await expect(handler(await event())).rejects.toBeInstanceOf(DeferError);
    expect((await payouts())[0].status).toBe("failed");
    expect((await open())[0]).toMatchObject({ kind: "payout_failed" });
    expect((await open())[0]!.detail).toMatchObject({ resultCodes: { operations: ["op_underfunded"] } });

    await handler(await event());
    const all = await payouts();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ status: "confirmed", attempts: 2, error: null });
    expect(await open()).toEqual([]);
  });

  it("retries the note after the money moved, without paying again", async () => {
    const { handler, stellar, fineract } = setup();
    fineract.addLoanNote.mockResolvedValueOnce({ resourceId: 1 }); // the repayment address note
    fineract.addLoanNote.mockRejectedValueOnce(new Error("fineract hiccup")); // the payout note
    await expect(handler(await event())).rejects.toThrow("hiccup");
    expect((await payouts())[0]).toMatchObject({ status: "confirmed", note_posted_at: null });

    await handler(await event());
    expect(stellar.submit).toHaveBeenCalledTimes(1);
    expect((await payouts())[0].note_posted_at).not.toBeNull();
  });

  it("pays each disbursement of a loan separately", async () => {
    const second = { id: TXN + 1, type: { id: 1, code: "x", value: "Disbursement", disbursement: true }, date: [2026, 12, 2], amount: 10 };
    const { handler, stellar } = setup({
      transactions: [{ id: TXN, type: { id: 1, code: "x", value: "Disbursement", disbursement: true }, date: [2026, 12, 1], amount: 25 }, second],
    });
    await handler(await event());
    await handler(await event({ ...disburseBody, response: { ...disburseBody.response, subResourceId: TXN + 1 } }));
    expect(stellar.submit).toHaveBeenCalledTimes(2);
    expect((await payouts()).map((p) => Number(p.amount)).sort()).toEqual([10, 25]);
  });

  it("refuses to pay for a disbursement that is not on the loan or was reversed", async () => {
    await expect(setup({ transactions: [] }).handler(await event())).rejects.toMatchObject({ kind: "disbursement_not_found" });
    const reversed = [{ id: TXN, type: { id: 1, code: "x", value: "D", disbursement: true }, date: [2026, 12, 1], amount: 25, manuallyReversed: true }];
    await expect(setup({ transactions: reversed }).handler(await event())).rejects.toMatchObject({ kind: "disbursement_reversed" });
    expect(await payouts()).toEqual([]);
  });

  it("will not treat a repayment transaction as the disbursement", async () => {
    const repayment = [{ id: TXN, type: { id: 2, code: "r", value: "Repayment", disbursement: false }, date: [2026, 12, 1], amount: 25 }];
    await expect(setup({ transactions: repayment }).handler(await event())).rejects.toMatchObject({ kind: "disbursement_not_found" });
  });

  it("calls an event without a loan or transaction id unreadable", async () => {
    const { handler } = setup();
    await expect(handler(await event({ response: { loanId: LOAN } }))).rejects.toMatchObject({ kind: "event_unreadable" });
    await expect(handler(await event({}))).rejects.toBeInstanceOf(PermanentError);
  });
});
