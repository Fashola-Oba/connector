import { disbursementIdFromHook, loanIdFromHook } from "@kopesha/fineract";
import { DeferError, PermanentError, type Handler } from "../events/dispatcher.js";
import { ensureLoanRecord, ensureRepaymentNote } from "../loans.js";
import { payOut, type PayoutDeps } from "../payouts.js";

/** LOAN DISBURSE: pay the borrower the disbursed amount in USDC. */
export function createDisbursedHandler(d: PayoutDeps): Handler {
  return async (event) => {
    const loanId = loanIdFromHook(event.payload);
    const txnId = disbursementIdFromHook(event.payload);
    if (loanId === undefined || txnId === undefined) {
      throw new PermanentError("disburse event carries no loan id or transaction id", "event_unreadable", loanId);
    }

    // the approve event may have been missed, so set the loan up here if needed
    const loan = await ensureLoanRecord(d, loanId, event.id);
    if (!loan) throw new DeferError("loan is not set up for payout yet, see the open exception", 1800);
    await ensureRepaymentNote(d, loan);

    // the webhook does not carry the amount, so read it from the disbursement itself
    const fineractLoan = await d.fineract.getLoan(loanId, { associations: ["transactions"] });
    const disbursement = fineractLoan.transactions?.find((t) => t.id === txnId && t.type.disbursement);
    if (!disbursement) throw new PermanentError(`disbursement ${txnId} not found on loan ${loanId}`, "disbursement_not_found", loanId);
    if (disbursement.manuallyReversed) {
      throw new PermanentError(`disbursement ${txnId} was reversed, nothing to pay`, "disbursement_reversed", loanId);
    }

    await payOut(d, loan, { id: txnId, amount: disbursement.amount }, event.id);
  };
}
