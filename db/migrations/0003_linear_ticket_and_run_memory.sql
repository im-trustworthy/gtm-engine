-- Linear ticket identity on contacts, and per-run working memory. Additive.
--
-- Re-runnable: IF NOT EXISTS throughout. Nothing is dropped or altered destructively.
--
-- Two additive changes:
--   1. Linear ticket identity on contacts. Every Supabase write is already idempotent through 0001's
--      UNIQUE constraints; Linear tickets had no database anchor, so a retried or overlapping run could
--      open a second ticket for the same contact. The partial unique index below closes that gap.
--   2. run_memory — per-run working memory. Unlike `learnings` (curated, written only by the PM,
--      approval-gated, versioned) this is not approval-gated: each run appends operational state
--      (accounts touched, hooks tried, prospects in flight) so the SDR avoids repeating itself across runs.

-- ── 1. Linear ticket identity ──
alter table contacts add column if not exists linear_issue_id  text;
alter table contacts add column if not exists linear_issue_url text;
-- Partial unique index: a retry or an overlapping run reuses the same ticket instead of creating another:
create unique index if not exists contacts_linear_issue_uidx
  on contacts (linear_issue_id) where linear_issue_id is not null;

-- ── 2. run_memory — per-run working memory; one row per run, idempotent on retry ──
create table if not exists run_memory (
  id                uuid primary key default gen_random_uuid(),
  run_id            uuid not null references run_state(id) on delete cascade,
  accounts_touched  jsonb not null default '[]'::jsonb,   -- [{account_id, company_name, vertical, trigger_signal}]
  hooks_tried       jsonb not null default '[]'::jsonb,   -- [{hook_id, variant_id, channel, contact_id}]
  in_flight         jsonb not null default '[]'::jsonb,   -- sourced-but-not-yet-contacted prospects
  summary           text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create unique index if not exists run_memory_run_id_uidx     on run_memory (run_id);
create index        if not exists run_memory_created_at_idx  on run_memory (created_at desc);

-- RLS as in 0002 (the service role bypasses it; anon/authenticated access is closed):
alter table public.run_memory enable row level security;
