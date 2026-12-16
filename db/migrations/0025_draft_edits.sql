-- draft_edits: what the operator changed in a staged draft before sending it. Additive.
--
-- Re-runnable: IF NOT EXISTS throughout. Nothing is dropped or altered.
--
-- The operator's edits to staged drafts before sending are the densest coaching signal the system gets.
-- Without this table they are lost: intake reconciles the send (drafts.send_status becomes 'sent') but
-- never compares the staged body with the body that actually went out. Each edit becomes a durable,
-- queryable event: one row per (first) send of a draft, holding both sides of the diff, so the analyst can
-- look for patterns that repeat.
--
-- Write path (src/pipeline/intake.ts, flag GTM_EDIT_MINING, default off): on a reconciled send
-- (markEmailDraftSent n>0), fetch the sent body from Gmail, normalize both sides
-- (src/pipeline/edit-normalize.ts) and insert here. The INSERT is ON CONFLICT (draft_id) DO NOTHING, keeping
-- the FIRST event, because a draft can legitimately be sent twice: updateDraftContent resets
-- send_status='not_sent' on a revision, so a revised and re-approved draft can be sent again, and that second
-- send must be a silent no-op here rather than a recurring unique violation.
--
-- Read path: getRecentDraftEdits (14-day window, at most 20 rows, normalized_identical=false only) feeds the
-- analyst's brief input only, not the working agents.

create table if not exists draft_edits (
  id                   uuid primary key default gen_random_uuid(),
  draft_id             uuid not null references drafts(id)   on delete cascade,
  contact_id           uuid not null references contacts(id) on delete cascade,
  gmail_message_id     text,                       -- the sent message the diff came from (audit trail)
  staged_subject       text,                       -- what the pipeline staged (email drafts carry subject)
  sent_subject         text,                       -- what actually went out
  staged_body          text not null,
  sent_body            text not null,
  -- true means normalization erased ALL differences (line wraps, signature or quote artifacts only: the
  -- operator sent it verbatim). The analyst reads only the false rows; true rows are the control group.
  normalized_identical boolean not null,
  edit_summary         jsonb,                      -- reserved for a future distilled summary (currently null)
  created_at           timestamptz not null default now()
);

-- One edit event per draft, keeping the first (see header). Also the idempotency key for the nightly
-- 7-day rescan of sent mail: a send seen again inserts nothing.
create unique index if not exists draft_edits_draft_uidx on draft_edits (draft_id);
-- The analyst's read path: recent real edits, newest first.
create index if not exists draft_edits_created_idx on draft_edits (created_at desc) where normalized_identical = false;
create index if not exists draft_edits_contact_idx on draft_edits (contact_id);

-- RLS as in 0002 (the service role bypasses it; anon/authenticated access is closed; the table holds
-- prospect-facing draft copy):
alter table public.draft_edits enable row level security;
