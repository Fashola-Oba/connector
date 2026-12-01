export type Status = "matched" | "missing_on_stellar" | "missing_in_fineract" | "amount_mismatch" | "loan_mismatch";
export type Kind = "disbursement" | "repayment" | "other";

/** Net cash moved through the treasury GL account by one Fineract transaction. */
export interface FineractMovement {
  /** undefined for entries that are not about a loan, such as a manual journal entry */
  loanId?: number;
  /** as Fineract writes it, "L12" for loan transaction 12 */
  transactionId: string;
  loanTransactionId?: number;
  /** into or out of the treasury */
  direction: "in" | "out";
  stroops: bigint;
  /** YYYY-MM-DD */
  date: string;
  /** the loan transaction's external id, "stellar-<operation id>" when the connector posted it */
  externalId?: string;
  /** Fineract's name for it, e.g. Repayment */
  type?: string;
}

export interface StellarMovement {
  operationId: string;
  txHash: string;
  direction: "in" | "out";
  stroops: bigint;
  assetCode: string;
  /** the muxed id the payment was addressed to, absent for plain payments */
  muxedId?: string;
  /** the other account, the payer for an inbound payment and the payee for an outbound one */
  counterparty: string;
  paidAt: Date;
}

/** A payout the connector made, the only link between a Fineract disbursement and its Stellar payment. */
export interface PayoutLink {
  loanId: number;
  fineractTransactionId: number;
  txHash: string;
}

/** What the connector did with a payment it saw arriving. */
export interface RepaymentLink {
  operationId: string;
  loanId: number | null;
  fineractTransactionId: number | null;
  status: string;
}

export interface ReconcileInput {
  fineract: FineractMovement[];
  stellar: StellarMovement[];
  payouts: PayoutLink[];
  repayments: RepaymentLink[];
}

export interface ReportItem {
  status: Status;
  kind: Kind;
  loanId?: number;
  fineract?: { transactionId: string; amount: string; date: string; externalId?: string; type?: string };
  stellar?: { operationId: string; txHash: string; amount: string; counterparty: string; paidAt: string; assetCode: string };
  note?: string;
}

export interface Report {
  summary: {
    total: number;
    byStatus: Record<Status, number>;
    /** USDC that matched, and USDC moved on either side with nothing to match against */
    matchedIn: string;
    matchedOut: string;
    unmatchedFineract: string;
    unmatchedStellar: string;
  };
  items: ReportItem[];
}
