-- Apollo playbook: the calibration knowledge base. Additive.
--
-- Re-runnable: IF NOT EXISTS throughout. Nothing is dropped or altered.
--
-- `npm run calibrate` runs practice agents that exercise each Apollo endpoint and write down what they
-- learn (parameters that work, credit cost, pitfalls, result shapes). Those findings land here as a
-- versioned, approval-gated knowledge base with at most one active version. The active, approved version is
-- injected into every agent's prompt (like learnings), so the agents get better at Apollo over time. The
-- table mirrors `learnings` (0001) but holds API mechanics written by calibration, where `learnings`
-- holds ICP, hook and voice strategy written by the PM.

create table if not exists apollo_playbook (
  id              uuid primary key default gen_random_uuid(),
  version         integer not null,
  content         jsonb not null,                 -- PlaybookContent: per-endpoint expertise entries
  summary         text,
  -- Defaults to FALSE so activation is always explicit (a row is activated only by approvePlaybookVersion).
  -- A pending row must never activate itself or collide with the single-active partial unique index.
  is_active       boolean not null default false,
  approval_status text not null default 'pending' check (approval_status in ('pending','approved','rejected')),
  written_by      text not null default 'calibration',
  source_run_id   uuid references run_state(id) on delete set null,
  created_at      timestamptz not null default now()
);
create unique index if not exists apollo_playbook_version_uidx       on apollo_playbook (version);
-- Single-active invariant: at most ONE row may have is_active=true (mirrors learnings_single_active_uidx).
-- A pending version is inserted with is_active=false so it never collides with the current active version.
create unique index if not exists apollo_playbook_single_active_uidx on apollo_playbook (is_active) where is_active = true;
create index        if not exists apollo_playbook_created_at_idx     on apollo_playbook (created_at desc);
create index        if not exists apollo_playbook_pending_idx        on apollo_playbook (approval_status) where approval_status = 'pending';

-- RLS as in 0002 (the service role bypasses it; anon/authenticated access is closed):
alter table public.apollo_playbook enable row level security;
