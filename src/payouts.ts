import {
  StellarTxError,
  buildPayment,
  parseTransaction,
  txExpired,
  txHashHex,
  type Keypair,
  type Stellar,
  type Transaction,
} from "@kopesha/stellar";
import { DeferError } from "./events/dispatcher.js";
import { raiseException, resolveExceptions } from "./exceptions.js";
import { checkBorrowerReady, type LoanDeps, type LoanRow } from "./loans.js";

export interface PayoutDeps extends Omit<LoanDeps, "stellar"> {
  stellar: Pick<Stellar, "loadAccount" | "submit" | "lookupTransaction" | "baseFee" | "passphrase">;
  /** signs payouts, the only place the treasury secret is held */
  treasuryKey: Keypair;
  /** swap in tests */
  now?: () => number;
}

interface PayoutRow {
  id: string;
  fineract_loan_id: string;
  status: "pending" | "submitted" | "confirmed" | "failed";
  tx_xdr: string | null;
  tx_hash: string | null;
  amount: string;
  note_posted_at: Date | null;
}

export interface Disbursement {
  /** Fineract's id for the disbursement transaction, part of the idempotency key */
  id: number;
  amount: number;
}

async function load(d: PayoutDeps, key: string): Promise<PayoutRow | undefined> {
  const { rows } = await d.pool.query("select * from payouts where idempotency_key = $1", [key]);
  return rows[0];
}

/**
 * Pays the borrower for one disbursement, at most once.
 *
 * The signed transaction is written down before it is sent. Any retry then resends that exact
 * transaction, and before resending it looks the hash up in case an earlier try already landed.
 * A new transaction is only built when the old one was rejected or has certainly expired.
 */
export async function payOut(d: PayoutDeps, loan: LoanRow, disb: Disbursement, eventId?: number): Promise<void> {
  const loanId = Number(loan.fineract_loan_id);
  const key = `disburse:${loanId}:${disb.id}`;
  const payout = await load(d, key);

  if (payout?.status === "confirmed") return finalize(d, loan, payout);

  if (payout?.tx_xdr && payout.tx_hash && payout.status !== "failed") {
    const landed = await d.stellar.lookupTransaction(payout.tx_hash);
    if (landed) return confirm(d, loan, payout, landed.ledger);
    const stored = parseTransaction(payout.tx_xdr, d.stellar.passphrase);
    if (!txExpired(stored, 60, (d.now ?? Date.now)())) return submit(d, loan, payout, stored, eventId);
    // expired and not on the ledger: it can never land now, so building a new one cannot pay twice
  }

  if (!(await checkBorrowerReady(d, loan, eventId))) throw new DeferError("borrower cannot receive USDC yet", 600);

  const tx = await buildPayment(d.stellar, {
    source: d.treasuryKey,
    destination: loan.borrower_address,
    asset: d.usdc,
    amount: disb.amount,
    memoText: `kopesha loan ${loanId}`,
  });
  const { rows } = await d.pool.query(
    `insert into payouts (fineract_loan_id, idempotency_key, destination, asset_code, amount, status, tx_xdr, tx_hash, attempts)
     values ($1, $2, $3, $4, $5, 'pending', $6, $7, 1)
     on conflict (idempotency_key) do update
       set tx_xdr = excluded.tx_xdr, tx_hash = excluded.tx_hash, status = 'pending', error = null,
           attempts = payouts.attempts + 1, updated_at = now()
     returning *`,
    [loanId, key, loan.borrower_address, d.usdc.getCode(), disb.amount, tx.toXDR(), txHashHex(tx)],
  );
  return submit(d, loan, rows[0], tx, eventId);
}

async function submit(d: PayoutDeps, loan: LoanRow, payout: PayoutRow, tx: Transaction, eventId?: number): Promise<void> {
  await d.pool.query("update payouts set status = 'submitted', updated_at = now() where id = $1", [payout.id]);
  try {
    const res = await d.stellar.submit(tx);
    return await confirm(d, loan, payout, res.ledger);
  } catch (e) {
    if (e instanceof StellarTxError) {
      // the network said no, so nothing was paid and a new attempt is safe
      await d.pool.query("update payouts set status = 'failed', error = $2, updated_at = now() where id = $1", [payout.id, e.message]);
      await raiseException(d.pool, {
        kind: "payout_failed",
        fineractLoanId: Number(loan.fineract_loan_id),
        payoutId: Number(payout.id),
        eventId,
        detail: { message: e.message, resultCodes: e.resultCodes, hash: e.hash },
      });
      throw new DeferError(`payout rejected: ${e.message}`, 900);
    }
    // anything else leaves the stored transaction in place, the next try resumes from it
    throw e;
  }
}

async function confirm(d: PayoutDeps, loan: LoanRow, payout: PayoutRow, ledger: number): Promise<void> {
  const { rows } = await d.pool.query(
    "update payouts set status = 'confirmed', ledger = $2, error = null, updated_at = now() where id = $1 returning *",
    [payout.id, ledger],
  );
  return finalize(d, loan, rows[0]);
}

/** Everything after the money has moved. Safe to run again if it stops halfway. */
async function finalize(d: PayoutDeps, loan: LoanRow, payout: PayoutRow): Promise<void> {
  const loanId = Number(loan.fineract_loan_id);
  await d.pool.query("update loans set status = 'disbursed', updated_at = now() where fineract_loan_id = $1 and status = 'approved'", [loanId]);
  await resolveExceptions(d.pool, "payout_failed", loanId);
  await resolveExceptions(d.pool, "borrower_not_ready", loanId);

  if (payout.note_posted_at) return;
  await d.fineract.addLoanNote(loanId, `Kopesha paid out ${Number(payout.amount)} ${d.usdc.getCode()} to ${loan.borrower_address}. Stellar transaction ${payout.tx_hash}`);
  await d.pool.query("update payouts set note_posted_at = now() where id = $1", [payout.id]);
}
