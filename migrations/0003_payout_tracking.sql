-- How many times a payout has been built, and whether Fineract has been told it was paid.

alter table payouts add column attempts integer not null default 0;
alter table payouts add column note_posted_at timestamptz;
