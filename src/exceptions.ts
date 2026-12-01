import type { Pool } from "./db/pool.js";

export interface NewException {
  kind: string;
  fineractLoanId?: number;
  repaymentId?: number;
  payoutId?: number;
  eventId?: number;
  detail?: Record<string, unknown>;
}

/** Records something a person has to look at. Raising the same open cause twice keeps the first. */
export async function raiseException(pool: Pool, e: NewException): Promise<void> {
  await pool.query(
    `insert into exceptions (kind, fineract_loan_id, repayment_id, payout_id, event_id, detail)
     values ($1, $2, $3, $4, $5, $6)
     on conflict do nothing`,
    [e.kind, e.fineractLoanId ?? null, e.repaymentId ?? null, e.payoutId ?? null, e.eventId ?? null, JSON.stringify(e.detail ?? {})],
  );
}

/** Closes open exceptions of a kind for a loan, for when the cause has been fixed. */
export async function resolveExceptions(pool: Pool, kind: string, fineractLoanId: number): Promise<void> {
  await pool.query(
    `update exceptions set status = 'resolved', resolved_at = now()
     where status = 'open' and kind = $1 and fineract_loan_id = $2`,
    [kind, fineractLoanId],
  );
}
