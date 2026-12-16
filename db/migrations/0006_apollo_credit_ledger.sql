-- Apollo credit ledger: meters every paid Apollo call. Additive.
--
-- Re-runnable: IF NOT EXISTS throughout. Nothing is dropped or altered.
--
-- Agents may use any useful Apollo endpoint (Company Search, Org Enrich, Job Postings, People Match, …),
-- bounded by a per-run ceiling (GTM_APOLLO_RUN_CREDIT_BUDGET, default 200) and a calendar-month hard cap
-- (GTM_APOLLO_MONTHLY_CREDIT_BUDGET, default 2500). Every call that costs credits writes a row here. The
-- run-scoped CreditAccountant (src/agents/credit-accountant.ts) reads the month-to-date sum to enforce the
-- cap and refuses once it is spent (agents then fall back to the free People Search). Send and sequence
-- endpoints are always blocked.

create table if not exists apollo_credit_ledger (
  id          uuid primary key default gen_random_uuid(),
  run_id      uuid references run_state(id) on delete set null,   -- null for the ad-hoc request lane
  endpoint    text not null,                                      -- 'mixed_companies/search' | 'people/match' | …
  credits     integer not null check (credits >= 0),
  created_at  timestamptz not null default now()
);
create index if not exists apollo_credit_ledger_created_at_idx on apollo_credit_ledger (created_at desc);
create index if not exists apollo_credit_ledger_run_id_idx     on apollo_credit_ledger (run_id);

-- RLS as in 0002 (the service role bypasses it; anon/authenticated access is closed):
alter table public.apollo_credit_ledger enable row level security;

-- Server-side calendar-month sum (UTC): the month-to-date the CreditAccountant reads on every reservation.
-- It is a database aggregate (not a client-side fetch and reduce) so it cannot be silently truncated by
-- PostgREST's row limit, and so concurrent runs see each other's confirmed spend (the monthly cap binds
-- across runs). The window is the UTC calendar month; an Apollo billing month may differ by a few hours
-- at the month boundary.
create or replace function gtm_apollo_credits_this_month()
returns bigint
language sql
stable
as $$
  select coalesce(sum(credits), 0)::bigint
  from apollo_credit_ledger
  where created_at >= date_trunc('month', now());
$$;
