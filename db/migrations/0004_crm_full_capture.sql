-- Make the database the system of record: store every draft and what the SDR found. Additive.
--
-- Re-runnable: IF NOT EXISTS throughout. Nothing is dropped or altered destructively.
--
-- Before this migration the database did not hold everything the pipeline produced: draft copy lived
-- only in Linear comments, the SDR's per-contact insights and sources were discarded, and the reason a
-- lead was held was not recorded on the contact. This adds those record surfaces. The draft lifecycle
-- columns (QA, review, send) are what the approval reader writes: review_status becomes 'approved' when
-- the operator approves, and send_status records the operator's own send once it is detected.
-- Nothing here adds a send path.

-- ════════════════════════════════════════════════════════════════════════════════════════
-- drafts — EVERY draft the Drafter generated, with its QA → review → send lifecycle.
--          Distinct from ab_log (which logs only approved/staged outreach for A/B outcome
--          analysis): drafts is the full record of what was produced, including held copy.
-- ════════════════════════════════════════════════════════════════════════════════════════
create table if not exists drafts (
  id               uuid primary key default gen_random_uuid(),
  contact_id       uuid not null references contacts(id) on delete cascade,
  run_id           uuid references run_state(id) on delete set null,
  channel          text not null check (channel in ('email','linkedin','x')),
  variant_id       text not null,                          -- A/B variant or single social touch
  hook_id          text,
  is_followup      boolean not null default false,
  subject          text,                                   -- email only
  body             text not null,
  proof_claims     jsonb not null default '[]'::jsonb,     -- seller proof points used (traceable to the profile's company doc)
  prospect_sources jsonb not null default '[]'::jsonb,     -- [{claim, url}] the Drafter verified
  qa_status        text not null default 'pending'
                     check (qa_status in ('pending','passed','flagged','revised')),
  review_status    text not null default 'pending'
                     check (review_status in ('pending','approved','held')),
  -- send_status stays 'not_sent' in phase A. Approval sets 'approved_to_send'; the operator's own send,
  -- once detected, sets 'sent'. 'skipped' means the operator chose the sibling A/B variant. These labels
  -- record state only; the engine has no send path in any phase.
  send_status      text not null default 'not_sent'
                     check (send_status in ('not_sent','approved_to_send','sent','skipped')),
  sent_at          timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
-- One row per draft identity: a re-run or revision upserts the SAME row (the final body wins), never a duplicate.
create unique index if not exists drafts_identity_uidx on drafts (contact_id, channel, variant_id, is_followup);
create index if not exists drafts_run_id_idx       on drafts (run_id);
create index if not exists drafts_contact_id_idx   on drafts (contact_id);
create index if not exists drafts_review_status_idx on drafts (review_status);
create index if not exists drafts_send_status_idx  on drafts (send_status) where send_status <> 'not_sent';

-- ════════════════════════════════════════════════════════════════════════════════════════
-- contacts — the SDR's per-contact findings and a hold reason on the row itself.
--   insights/sources come from the SDR's candidate output.
--   hold_reason records WHY a lead was held (by QA or the PM), so the database explains itself without Linear.
-- ════════════════════════════════════════════════════════════════════════════════════════
alter table contacts add column if not exists insights    jsonb not null default '[]'::jsonb;  -- string[]
alter table contacts add column if not exists sources     jsonb not null default '[]'::jsonb;  -- [{label,url}]
alter table contacts add column if not exists hold_reason text;
-- contacts.status is free text (no check constraint in 0001), so the 'held' value needs no DDL.

-- RLS as in 0002 (the service role bypasses it; anon/authenticated access is closed):
alter table public.drafts enable row level security;
