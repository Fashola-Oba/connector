-- Retry timing for events, and a marker so the repayment address note is posted once.

alter table webhook_events add column next_attempt_at timestamptz not null default now();

alter table loans add column repayment_note_posted_at timestamptz;

-- Which event an exception came from.
alter table exceptions add column event_id bigint references webhook_events (id);

-- At most one open exception per cause. The cause is the loan, repayment or payout it is about,
-- so the same problem raised again by a later event does not stack. Only an exception with none
-- of those (a broken event) is told apart by its event.
create unique index exceptions_one_open_per_cause
  on exceptions (
    kind,
    coalesce(fineract_loan_id, 0),
    coalesce(repayment_id, 0),
    coalesce(payout_id, 0),
    (case when fineract_loan_id is null and repayment_id is null and payout_id is null then coalesce(event_id, 0) else 0 end)
  )
  where status = 'open';
