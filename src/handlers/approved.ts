import { loanIdFromHook } from "@kopesha/fineract";
import { PermanentError, type Handler } from "../events/dispatcher.js";
import { checkBorrowerReady, ensureLoanRecord, ensureRepaymentNote, type LoanDeps } from "../loans.js";

/** LOAN APPROVE: give the loan its repayment address, tell Fineract about it, and check the borrower can be paid. */
export function createApprovedHandler(d: LoanDeps): Handler {
  return async (event) => {
    const loanId = loanIdFromHook(event.payload);
    if (loanId === undefined) throw new PermanentError("approve event carries no loan id", "event_unreadable");

    const row = await ensureLoanRecord(d, loanId, event.id);
    if (!row) return;

    await ensureRepaymentNote(d, row);
    await checkBorrowerReady(d, row, event.id);
  };
}
