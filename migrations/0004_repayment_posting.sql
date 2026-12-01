-- Retry state for posting repayments to Fineract.

alter table repayments add column post_attempts integer not null default 0;
alter table repayments add column next_attempt_at timestamptz not null default now();
