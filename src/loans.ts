import { FineractError, type FineractClient } from "@kopesha/fineract";
import { StrKey, checkRecipient, muxedAddressForLoan, type Asset, type Stellar } from "@kopesha/stellar";
import type { Pool } from "./db/pool.js";
import { PermanentError } from "./events/dispatcher.js";
import { raiseException, resolveExceptions } from "./exceptions.js";

export interface LoanDeps {
  pool: Pool;
  fineract: Pick<FineractClient, "getLoan" | "getDatatableRow" | "addLoanNote">;
  stellar: Pick<Stellar, "loadAccount">;
  /** public key of the lender account that holds the USDC */
  treasury: string;
  usdc: Asset;
  /** Fineract has no USDC currency, loans are booked in this one at 1 to 1 */
  currency: string;
  /** datatable holding the borrower's stellar_address */
  addressTable: string;
}

export interface LoanRow {
  fineract_loan_id: string;
  fineract_client_id: string;
  status: string;
  borrower_address: string;
  muxed_address: string;
  principal: string;
  repayment_note_posted_at: Date | null;
}

async function find(pool: Pool, loanId: number): Promise<LoanRow | undefined> {
  const { rows } = await pool.query("select * from loans where fineract_loan_id = $1", [loanId]);
  return rows[0];
}

/**
 * Makes sure the loan has a row with its repayment address, creating it from Fineract if needed.
 * Returns undefined when the loan cannot be set up yet, after raising an exception to say why.
 */
export async function ensureLoanRecord(d: LoanDeps, loanId: number, eventId?: number): Promise<LoanRow | undefined> {
  const existing = await find(d.pool, loanId);
  if (existing) return existing;

  let loan;
  try {
    loan = await d.fineract.getLoan(loanId);
  } catch (e) {
    if (e instanceof FineractError && e.status === 404) {
      throw new PermanentError(`loan ${loanId} does not exist in Fineract`, "loan_not_found", loanId);
    }
    throw e;
  }

  const blocked = async (kind: string, detail: Record<string, unknown>) => {
    await raiseException(d.pool, { kind, fineractLoanId: loanId, eventId, detail });
    return undefined;
  };

  if (loan.currency.code !== d.currency) {
    return blocked("unsupported_currency", { expected: d.currency, got: loan.currency.code });
  }

  const row = await d.fineract.getDatatableRow<{ stellar_address?: string | null }>(d.addressTable, loan.clientId);
  const address = row?.stellar_address?.trim();
  if (!address) return blocked("borrower_no_stellar_address", { clientId: loan.clientId });
  if (!StrKey.isValidEd25519PublicKey(address)) return blocked("borrower_address_invalid", { clientId: loan.clientId, address });

  await d.pool.query(
    `insert into loans (fineract_loan_id, fineract_client_id, status, borrower_address, muxed_address, principal, currency)
     values ($1, $2, 'approved', $3, $4, $5, $6)
     on conflict (fineract_loan_id) do nothing`,
    [loanId, loan.clientId, address, muxedAddressForLoan(d.treasury, loanId), loan.approvedPrincipal ?? loan.principal, d.currency],
  );
  for (const kind of ["borrower_no_stellar_address", "borrower_address_invalid"]) {
    await resolveExceptions(d.pool, kind, loanId);
  }
  return find(d.pool, loanId);
}

/** Tells whoever looks at the loan in Fineract where it gets repaid. Posted once, even across retries. */
export async function ensureRepaymentNote(d: LoanDeps, row: LoanRow): Promise<void> {
  if (row.repayment_note_posted_at) return;
  await d.fineract.addLoanNote(Number(row.fineract_loan_id), `Kopesha repayment address (pay ${d.usdc.getCode()} here): ${row.muxed_address}`);
  await d.pool.query("update loans set repayment_note_posted_at = now(), updated_at = now() where fineract_loan_id = $1", [row.fineract_loan_id]);
}

/** Raises or clears the "borrower cannot receive USDC yet" exception, returns whether payout is possible. */
export async function checkBorrowerReady(d: LoanDeps, row: LoanRow, eventId?: number): Promise<boolean> {
  const loanId = Number(row.fineract_loan_id);
  const check = await checkRecipient(d.stellar, row.borrower_address, d.usdc);
  if (check.ok) {
    await resolveExceptions(d.pool, "borrower_not_ready", loanId);
    return true;
  }
  await raiseException(d.pool, {
    kind: "borrower_not_ready",
    fineractLoanId: loanId,
    eventId,
    detail: { reason: check.reason, address: row.borrower_address },
  });
  return false;
}
