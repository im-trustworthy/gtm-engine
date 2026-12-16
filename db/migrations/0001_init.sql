-- Initial schema: the seven core tables (run_state, accounts, contacts, dedupe, ab_log, sent_emails,
-- learnings), the extensions they need, and their indexes.
--
-- Idempotency is structural: UNIQUE constraints stop a run that is retried after a partial failure from
-- creating duplicate drafts, counting credits twice or duplicating records.
-- Re-runnable: uses IF NOT EXISTS throughout.

-- ── extensions ──
create extension if not exists pgcrypto;   -- gen_random_uuid()
create extension if not exists pg_trgm;     -- fuzzy company-name dedupe (drop the trgm index below to remove)

-- ════════════════════════════════════════════════════════════════════════════════════════
-- run_state — one row per run: the idempotency ledger and the run log
-- ════════════════════════════════════════════════════════════════════════════════════════
create table if not exists run_state (
  id                uuid primary key default gen_random_uuid(),
  idempotency_key   text not null unique,                 -- retry resolves to the same row
  trigger_source    text not null default 'cron',         -- cron | linear_run_now | endpoint
  phase             text not null default 'A' check (phase in ('A','B','C')),
  status            text not null default 'running' check (status in ('running','completed','failed','partial')),
  qualified_count   integer not null default 0,
  qualified_by_tier jsonb   not null default '{}'::jsonb,
  email_drafts_staged integer not null default 0,
  linkedin_staged   integer not null default 0,
  x_staged          integer not null default 0,
  credits_spent     integer not null default 0,
  errors            jsonb   not null default '[]'::jsonb,
  gaps              text,
  started_at        timestamptz not null default now(),
  completed_at      timestamptz,                          -- NULL means the run may have died before the brief
  created_at        timestamptz not null default now()
);
create index if not exists run_state_started_at_idx on run_state (started_at desc);
create index if not exists run_state_status_open_idx on run_state (status) where status in ('running','failed','partial');

-- ════════════════════════════════════════════════════════════════════════════════════════
-- accounts — local mirror of the Apollo organization record
-- ════════════════════════════════════════════════════════════════════════════════════════
create table if not exists accounts (
  id                 uuid primary key default gen_random_uuid(),
  apollo_account_id  text unique,                          -- Apollo's id; UNIQUE makes the upsert idempotent
  company_name       text not null,
  domain             text,
  vertical           text,                                 -- industry label from sourcing
  trigger_signal     text,                                 -- the concrete trigger the SDR found
  signal_source      text,                                 -- where the trigger came from (signalSource in src/agents/schemas.ts)
  icp_fit_rationale  text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);
create index if not exists accounts_domain_idx on accounts (lower(domain));
create index if not exists accounts_company_name_trgm_idx on accounts using gin (company_name gin_trgm_ops);

-- ════════════════════════════════════════════════════════════════════════════════════════
-- contacts — local mirror of the Apollo contact record plus the qualified-lead working row
-- ════════════════════════════════════════════════════════════════════════════════════════
create table if not exists contacts (
  id                     uuid primary key default gen_random_uuid(),
  apollo_contact_id      text unique,
  account_id             uuid references accounts(id) on delete set null,
  full_name              text not null,
  title                  text,
  seniority              text,
  linkedin_url           text,
  x_handle               text,
  work_email             text,                             -- work emails only; NULL until enriched
  email_enrichment_status text not null default 'not_needed'
                           check (email_enrichment_status in ('not_needed','needed','approve_to_enrich','enriched')),
  score                  integer check (score between 0 and 100),
  score_breakdown        jsonb,                            -- {icp_fit, signal_strength, timing, reachability, strategic_value}
  tier                   text check (tier in ('A','B','C','D')),
  disposition            text not null default 'pursue' check (disposition in ('pursue','nurture','discard')),
  assigned_channel       text check (assigned_channel in ('email','linkedin','x')),
  assigned_hook_id       text,
  status                 text not null default 'sourced',  -- mirrors the Linear ticket flow
  do_not_contact         boolean not null default false,
  last_contacted_at      timestamptz,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create unique index if not exists contacts_work_email_uidx on contacts (lower(work_email)) where work_email is not null;
create index if not exists contacts_account_id_idx on contacts (account_id);
create index if not exists contacts_tier_score_idx on contacts (tier, score desc) where disposition = 'pursue';
create index if not exists contacts_status_idx on contacts (status);
create index if not exists contacts_dnc_idx on contacts (do_not_contact) where do_not_contact = true;

-- ════════════════════════════════════════════════════════════════════════════════════════
-- dedupe — dedupe and suppression ledger, checked in code before anything is staged.
-- Suppression lives here via `reason`; there is no separate suppression table.
-- ════════════════════════════════════════════════════════════════════════════════════════
create table if not exists dedupe (
  id            uuid primary key default gen_random_uuid(),
  dedupe_key    text not null,                              -- lower(work_email) | domain|name | linkedin_url
  contact_id    uuid references contacts(id) on delete cascade,
  reason        text not null check (reason in ('active_conversation','contacted_within_30d','do_not_contact')),
  channel       text check (channel in ('email','linkedin','x')),
  source_run_id uuid references run_state(id) on delete set null,
  suppressed_at timestamptz not null default now(),
  expires_at    timestamptz,                                -- contacted_within_30d: +30d; NULL means permanent (do not contact)
  created_at    timestamptz not null default now()
);
-- Idempotent re-assertion (COALESCE so a NULL channel doesn't defeat the unique constraint):
create unique index if not exists dedupe_identity_uidx on dedupe (dedupe_key, reason, coalesce(channel, 'all'));
create index if not exists dedupe_key_idx on dedupe (dedupe_key);
-- Live-suppression filtering uses now() at QUERY time (not in an index predicate — now() is not
-- immutable). This index supports sweeping/expiring the 30-day window:
create index if not exists dedupe_expires_at_idx on dedupe (expires_at) where expires_at is not null;

-- ════════════════════════════════════════════════════════════════════════════════════════
-- ab_log — every staged or sent message; the analyst's reply-rate analysis reads it
-- ════════════════════════════════════════════════════════════════════════════════════════
create table if not exists ab_log (
  id          uuid primary key default gen_random_uuid(),
  contact_id  uuid not null references contacts(id) on delete cascade,
  run_id      uuid references run_state(id) on delete set null,
  channel     text not null check (channel in ('email','linkedin','x')),
  hook_id     text not null,
  variant_id  text,
  subject     text,                                         -- email only
  outcome     text not null default 'no_reply' check (outcome in ('no_reply','reply','positive','meeting')),
  is_followup boolean not null default false,
  staged_at   timestamptz not null default now(),
  outcome_at  timestamptz,
  created_at  timestamptz not null default now()
);
create index if not exists ab_log_contact_id_idx on ab_log (contact_id);
create index if not exists ab_log_hook_variant_channel_idx on ab_log (hook_id, variant_id, channel);
create index if not exists ab_log_outcome_idx on ab_log (outcome) where outcome in ('positive','meeting');
create index if not exists ab_log_staged_at_idx on ab_log (staged_at desc);

-- ════════════════════════════════════════════════════════════════════════════════════════
-- sent_emails — rolling 7-day email-cap counter.
-- The cap query: count(*) where sent_at >= now() - interval '7 days' and status in ('staged','sent')
-- ════════════════════════════════════════════════════════════════════════════════════════
create table if not exists sent_emails (
  id             uuid primary key default gen_random_uuid(),
  contact_id     uuid references contacts(id) on delete set null,  -- SET NULL so the cap never under-counts
  gmail_draft_id text,                                              -- UNIQUE so a retry never counts twice
  run_id         uuid references run_state(id) on delete set null,
  subject        text,
  variant_id     text,
  status         text not null default 'staged' check (status in ('staged','sent','discarded')),
  sent_at        timestamptz not null default now(),                -- the rolling-window basis
  created_at     timestamptz not null default now()
);
create unique index if not exists sent_emails_gmail_draft_uidx on sent_emails (gmail_draft_id) where gmail_draft_id is not null;
-- Partial index over countable rows; the 7-day bound is applied at query time:
create index if not exists sent_emails_sent_at_idx on sent_emails (sent_at desc) where status in ('staged','sent');
create index if not exists sent_emails_contact_id_idx on sent_emails (contact_id);

-- ════════════════════════════════════════════════════════════════════════════════════════
-- learnings — curated learnings document; single writer (the PM); append-only versioned rows
-- ════════════════════════════════════════════════════════════════════════════════════════
create table if not exists learnings (
  id              uuid primary key default gen_random_uuid(),
  version         integer not null,
  content         jsonb not null,
  summary         text,
  is_active       boolean not null default true,
  approval_status text not null default 'pending' check (approval_status in ('pending','approved','rejected')),
  written_by      text not null default 'PM',
  source_run_id   uuid references run_state(id) on delete set null,
  created_at      timestamptz not null default now()
);
create unique index if not exists learnings_version_uidx on learnings (version);
create unique index if not exists learnings_single_active_uidx on learnings (is_active) where is_active = true;
create index if not exists learnings_created_at_idx on learnings (created_at desc);
create index if not exists learnings_pending_idx on learnings (approval_status) where approval_status = 'pending';
