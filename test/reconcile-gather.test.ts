import { readFileSync } from "node:fs";
import type { JournalEntry } from "@kopesha/fineract";
import { Asset, TESTNET, createStellar } from "@kopesha/stellar";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { reconcile } from "../src/reconcile/engine.js";
import { fineractMovements, gather, isoDate } from "../src/reconcile/gather.js";
import { TEST_DATABASE_URL, createTestDb } from "./helpers/db.js";

const read = (f: string) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url), "utf8"));
// real Fineract entries on the treasury account: a disbursement, a repayment, and an undone repayment
const journal = read("journal-treasury.json").pageItems as JournalEntry[];
// the real treasury history on testnet: issuer funding, two payouts, a direct and a path repayment
const history = read("horizon/treasury-payments.json");
const [, funding, payout1, payout2, direct, path] = history;

const treasury = "GADI6NKSRUO3IUGSD4UZM2A3DIACU3YDMMFV5K3RJIL6CNARJYXUPFMY";
const usdc = new Asset("USDC", "GCDYQWHRGYAWE3YOAF4MZVV4K3IN7XRK7JOEDA7SIS6Q7YMEGM46IUHM");

const txn = (id: number, value: string, externalId?: string, amount = 0) => ({ id, type: { id: 1, code: value, value }, amount, date: [2026, 12, 1], ...(externalId ? { externalId } : {}) });

describe("isoDate", () => {
  it("reads fineract's array and a text date", () => {
    expect(isoDate([2026, 12, 1])).toBe("2026-12-01");
    expect(isoDate([2026, 3, 14])).toBe("2026-03-14");
    expect(isoDate("2026-12-01T10:00:00Z")).toBe("2026-12-01");
  });
});

describe("fineractMovements on the real journal", () => {
  const fineract = {
    getLoan: vi.fn(async () => ({
      transactions: [txn(1, "Disbursement"), txn(2, "Accrual"), txn(3, "Repayment", "stellar-probe-1"), txn(4, "Repayment", "stellar-probe-2")],
    })),
  };
  const d = { fineract } as never;

  it("turns entries into one net cash movement per transaction", async () => {
    const m = await fineractMovements(d, journal);
    expect(m.map((x) => [x.transactionId, x.direction, x.stroops])).toEqual([
      ["L1", "out", 250_000_000n],
      ["L3", "in", 100_000_000n],
    ]);
  });

  it("drops the undone repayment, whose entry and mirror cancel out", async () => {
    const m = await fineractMovements(d, journal);
    expect(m.some((x) => x.transactionId === "L4")).toBe(false);
  });

  it("carries the loan, the transaction, the date and what the loan says about it", async () => {
    const [disbursement, repayment] = await fineractMovements(d, journal);
    expect(disbursement).toMatchObject({ loanId: 2, loanTransactionId: 1, date: "2026-12-01", type: "Disbursement" });
    expect(disbursement).not.toHaveProperty("externalId");
    expect(repayment).toMatchObject({ loanId: 2, loanTransactionId: 3, type: "Repayment", externalId: "stellar-probe-1" });
  });

  it("asks for each loan once", async () => {
    fineract.getLoan.mockClear();
    await fineractMovements(d, journal);
    expect(fineract.getLoan).toHaveBeenCalledTimes(1);
  });

  it("keeps a movement even if the loan cannot be read", async () => {
    const broken = { getLoan: vi.fn(async () => Promise.reject(new Error("404"))) } as never;
    const m = await fineractMovements({ fineract: broken } as never, journal);
    expect(m).toHaveLength(2);
    expect(m[0]).not.toHaveProperty("type");
  });

  it("treats an entry that is not a loan transaction as having no loan", async () => {
    const manual = { ...journal[0]!, transactionId: "M9", entityType: undefined, entityId: undefined } as JournalEntry;
    const m = await fineractMovements(d, [manual]);
    expect(m[0]).toMatchObject({ transactionId: "M9", direction: "out" });
    expect(m[0]).not.toHaveProperty("loanId");
  });

  it("nets several entries of one transaction, not just pairs", async () => {
    const e = (type: "DEBIT" | "CREDIT", amount: number) => ({ ...journal[1]!, entryType: { id: 1, code: "x", value: type }, amount }) as JournalEntry;
    const m = await fineractMovements(d, [e("DEBIT", 7), e("DEBIT", 3), e("CREDIT", 4)]);
    expect(m[0]).toMatchObject({ direction: "in", stroops: 60_000_000n });
  });
});

describe.skipIf(!TEST_DATABASE_URL)("gather and reconcile together", () => {
  let db: Awaited<ReturnType<typeof createTestDb>>;
  beforeAll(async () => {
    db = await createTestDb();
  });
  afterAll(async () => {
    await db.cleanup();
  });
  beforeEach(async () => {
    for (const t of ["exceptions", "repayments", "payouts", "loans"]) await db.pool.query(`delete from ${t}`);
    await db.pool.query(
      `insert into loans (fineract_loan_id, fineract_client_id, status, borrower_address, muxed_address, principal)
       values (7, 1, 'disbursed', 'G' || repeat('A', 55), $1, 25)`,
      [direct.to_muxed],
    );
  });

  // Fineract's books for loan 7: the 25 payout and the two repayments, as the connector would have booked them
  const entry = (txn: number, type: "DEBIT" | "CREDIT", amount: number): JournalEntry =>
    ({ ...journal[0]!, transactionId: `L${txn}`, entryType: { id: 1, code: "x", value: type }, amount, entityId: 7 }) as JournalEntry;

  const stub = (entries: JournalEntry[], gl: object | null = { id: 1, name: "Stellar treasury (USDC)", glCode: "11000" }) => {
    const server = {
      payments: () => {
        const b = { forAccount: () => b, cursor: () => b, order: () => b, limit: () => b, call: async () => ({ records: history }) };
        return b;
      },
    };
    return {
      pool: db.pool,
      treasury,
      usdc,
      glCode: "11000",
      stellar: createStellar({ ...TESTNET, server: server as never, sleep: async () => {}, retryDelayMs: 0 }),
      fineract: {
        findGlAccountByCode: vi.fn(async () => gl),
        listAllJournalEntries: vi.fn(async () => entries),
        getLoan: vi.fn(async () => ({
          transactions: [txn(14, "Disbursement"), txn(21, "Repayment", `stellar-${direct.id}`), txn(22, "Repayment", `stellar-${path.id}`)],
        })),
      },
    } as never;
  };

  const books = [entry(14, "CREDIT", 25), entry(21, "DEBIT", 5), entry(22, "DEBIT", 3)];

  const addPayout = (status: string, hash: string, key = "disburse:7:14") =>
    db.pool.query(
      `insert into payouts (fineract_loan_id, idempotency_key, destination, asset_code, amount, status, tx_hash)
       values (7, $1, 'G' || repeat('A', 55), 'USDC', 25, $2, $3)`,
      [key, status, hash],
    );

  it("matches a payout and two repayments against real Horizon records, and finds the stray payment", async () => {
    await addPayout("confirmed", payout2.transaction_hash);
    const g = await gather(stub(books));
    expect(g.ignoredTopups).toBe(1);
    expect(g.glAccount).toEqual({ id: 1, code: "11000", name: "Stellar treasury (USDC)" });

    const r = reconcile(g.input);
    expect(r.summary.byStatus).toMatchObject({ matched: 3, missing_in_fineract: 1, missing_on_stellar: 0, amount_mismatch: 0 });
    const stray = r.items.find((i) => i.status === "missing_in_fineract")!;
    expect(stray.stellar).toMatchObject({ operationId: payout1.id, amount: "1.2500000" });
    expect(stray.note).toContain("did not make");
    expect(r.summary).toMatchObject({ matchedOut: "25.0000000", matchedIn: "8.0000000", unmatchedStellar: "1.2500000" });
  });

  it("does not count the issuer's funding as a movement", async () => {
    await addPayout("confirmed", payout2.transaction_hash);
    const g = await gather(stub(books));
    expect(g.input.stellar.map((s) => s.operationId)).not.toContain(funding.id);
  });

  it("only links payouts that were confirmed", async () => {
    await addPayout("failed", payout2.transaction_hash);
    const g = await gather(stub(books));
    expect(g.input.payouts).toEqual([]);
    expect(reconcile(g.input).items.find((i) => i.fineract?.transactionId === "L14")?.status).toBe("missing_on_stellar");
  });

  it("reads the connector's repayment records as links", async () => {
    await db.pool.query(
      `insert into repayments (stellar_operation_id, stellar_tx_hash, fineract_loan_id, muxed_id, source_account, asset_code, amount, paid_at, status, fineract_transaction_id)
       values ($1, $2, 7, 7, 'G' || repeat('A', 55), 'USDC', 5, now(), 'posted', 21)`,
      [direct.id, direct.transaction_hash],
    );
    const g = await gather(stub(books));
    expect(g.input.repayments).toEqual([{ operationId: direct.id, loanId: 7, fineractTransactionId: 21, status: "posted" }]);
  });

  it("finds a repayment Fineract never booked", async () => {
    await addPayout("confirmed", payout2.transaction_hash);
    const g = await gather(stub([entry(14, "CREDIT", 25), entry(21, "DEBIT", 5)]));
    const r = reconcile(g.input);
    const lost = r.items.find((i) => i.stellar?.operationId === path.id)!;
    expect(lost.status).toBe("missing_in_fineract");
  });

  it("says so when the GL account does not exist", async () => {
    await expect(gather(stub([], null))).rejects.toThrow("no GL account with code 11000");
  });
});
