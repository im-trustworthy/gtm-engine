-- Campaign engine: per-contact sequence state, and a touch number on drafts and ab_log.
--
-- Re-runnable (IF NOT EXISTS). The drafts identity index is dropped and recreated under the SAME name,
-- which is idempotent on re-run.
--
-- On a database that already holds drafts, back up the table first (for example
-- `create table drafts_backup_0013 as select * from drafts;`, removed again by 0019). This migration
-- rewrites no row data beyond the touch_number backfill below, but it changes the drafts identity index.
--
-- The application's upsertDraft conflict target is (contact_id, channel, variant_id, touch_number), so this
-- migration must be applied before running code that expects it.

-- ── 1. campaign_state — one row per contact sequence: the cadence clock and the per-contact hook ledger.
--    The follow-ups scheduler (src/orchestrator/followups.ts) reads and writes it.
create table if not exists campaign_state (
  contact_id        uuid primary key references contacts(id) on delete cascade,
  channel           text not null default 'email',
  status            text not null default 'active'
                      check (status in ('active','stopped_reply','stopped_manual','exhausted','held')),
  touch_number      int  not null default 1,           -- last touch generated/staged
  max_touches       int  not null default 3,           -- AE per-lead; 3 is the default (clamped to 2-4 in code)
  last_touch_at     timestamptz,                        -- when the last touch was SENT (by the operator)
  next_touch_due_at timestamptz,                        -- the clock the scheduler reads
  hooks_used        text[] not null default '{}',       -- canonical hook_ids this contact has already seen
  gmail_thread_id   text,                               -- the thread touch 1 created (reply matching and threading)
  stop_reason       text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists campaign_state_due_idx on campaign_state (status, next_touch_due_at);

-- ── 2. A touch number on drafts and ab_log.
--    is_followup (boolean) cannot tell touch 2 from touch 3: both would collide on the identity index and
--    overwrite each other. touch_number is the ordinal; is_followup stays as a derived convenience (touch_number>1).
alter table drafts add column if not exists touch_number int not null default 1;
alter table ab_log add column if not exists touch_number int not null default 1;

-- Backfill: existing follow-up drafts (is_followup=true) must not collapse onto the touch-1 row's
-- touch_number=1. Map the boolean one-to-one (false→1, true→2): because the OLD unique index kept
-- (contact,channel,variant,is_followup) distinct, this mapping keeps (contact,channel,variant,touch_number)
-- distinct too, so the new unique index below cannot hit a duplicate. The `and touch_number = 1` guard makes
-- this idempotent and stops a re-run from resetting a later touch 3 back to 2. On a new database it does nothing.
update drafts set touch_number = 2 where is_followup = true and touch_number = 1;
update ab_log set touch_number = 2 where is_followup = true and touch_number = 1;

-- Replace the drafts identity index so touches after the first are DISTINCT rows. Same name, so it is
-- idempotent on re-run. The backfill above guarantees no duplicate (contact,channel,variant,touch_number)
-- tuple, so creating the unique index cannot fail on existing data.
drop index if exists drafts_identity_uidx;
create unique index if not exists drafts_identity_uidx
  on drafts (contact_id, channel, variant_id, touch_number);
