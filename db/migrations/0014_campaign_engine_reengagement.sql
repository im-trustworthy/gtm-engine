-- Campaign engine: per-lead cadence and exhaustion / re-engagement state on campaign_state. Additive.
--
-- Re-runnable (IF NOT EXISTS; the status CHECK is dropped and re-added).
--
-- Adds nullable columns, two counters with defaults, a wider status CHECK and one index. It rewrites no
-- existing row data (the two counters fill every row with their defaults: re_engage_count=0,
-- account_contacts_tried=1). On a database that already holds campaigns, back up campaign_state first
-- (for example `create table campaign_state_backup_0014 as select * from campaign_state;`, removed again by 0019).
--
-- The per-lead cadence columns are copied from the contact when a sequence starts (see 0015: the AE's
-- touch plan is stored on the contact at qualify time).

-- ── 1. Per-lead cadence, copied from the contact when the sequence starts; the scheduler reads THIS row.
alter table campaign_state add column if not exists cadence_days      int;
alter table campaign_state add column if not exists touch_angles      text[];
alter table campaign_state add column if not exists cadence_rationale text;

-- ── 2. Exhaustion and re-engagement: the timeout clock, the chosen disposition and the recycle guards.
alter table campaign_state add column if not exists re_engage_at           timestamptz;             -- timeout clock (like next_touch_due_at)
alter table campaign_state add column if not exists re_engage_months       int;                     -- 1..3, the AE's call (set at qualify)
alter table campaign_state add column if not exists re_engage_rationale    text;                    -- shown on the Timeout ticket
alter table campaign_state add column if not exists re_engage_count        int  not null default 0; -- guard: < 2 re-engagements per contact
alter table campaign_state add column if not exists account_contacts_tried int  not null default 1; -- guard: < 3 contacts per account (recycle path)
alter table campaign_state add column if not exists disposition           text;                     -- 'close' | 'timeout' | 'multithread'
alter table campaign_state add column if not exists spawned_contact_id    uuid references contacts(id) on delete set null;  -- the multi-thread sibling

-- ── 3. Widen the status CHECK with the disposition lifecycle states. Postgres has no MODIFY, so drop and add.
alter table campaign_state drop constraint if exists campaign_state_status_check;
alter table campaign_state add constraint campaign_state_status_check
  check (status in ('active','stopped_reply','stopped_manual','exhausted','held',
                    'needs_disposition','timeout','closed_no_response','multithread_spawned'));

-- ── 4. The timeout scheduler's due-query index (mirrors campaign_state_due_idx).
create index if not exists campaign_state_reengage_idx on campaign_state (status, re_engage_at);
