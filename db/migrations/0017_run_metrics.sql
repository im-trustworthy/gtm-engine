-- run_metrics: per-run observability for the local dashboard (`npm run dash`).
--
-- One row per pipeline run, written best-effort at the end of the run (pipeline.ts). Holds the Claude token
-- tally (TokenAccountant, captured from each agent's SDK usage) plus a few run facts the pipeline already
-- computes, so the dashboard can graph tokens, qualified leads, credits and duration per night.
-- Additive and read-side only; no existing table changes.

create table if not exists run_metrics (
  id                     uuid primary key default gen_random_uuid(),
  run_id                 uuid not null,                 -- run_state.id for this run (not FK'd — run_state close is best-effort too)
  run_date               date not null,                 -- ctx.nowIso date — the "night" this run belongs to
  trigger_source         text not null,                 -- cron | linear_run_now | endpoint | campaign
  phase                  text not null,                 -- rollout phase A | B | C
  started_at             timestamptz not null,
  finished_at            timestamptz not null,
  duration_s             int  not null default 0,
  -- token tally: usage counts, not dollars (API-key auth bills per token; subscription auth does not)
  tokens_input           bigint not null default 0,
  tokens_output          bigint not null default 0,
  tokens_cache_creation  bigint not null default 0,
  tokens_cache_read      bigint not null default 0,     -- tracked apart: cheap, would dwarf real spend
  tokens_total           bigint not null default 0,     -- input + output + cache_creation (the headline)
  agent_calls            int  not null default 0,       -- agent invocations that reported usage
  tokens_by_phase        jsonb not null default '{}'::jsonb,  -- { source: {…totals}, qualify: {…}, draft: {…} }
  tokens_by_agent        jsonb not null default '{}'::jsonb,  -- { sdr: {…totals}, ae: {…}, drafter: {…} }
  -- run facts (already computed by the pipeline; mirrored here so the dash needs one read)
  qualified_total        int  not null default 0,
  qualified_by_tier      jsonb not null default '{}'::jsonb,
  apollo_credits         int  not null default 0,
  gaps_count             int  not null default 0,
  created_at             timestamptz not null default now()
);

create index if not exists run_metrics_run_date_idx on run_metrics (run_date desc);
create index if not exists run_metrics_run_id_idx on run_metrics (run_id);
