-- Contact lifecycle funnel: how far down the outreach funnel each prospect has gone. Additive.
--
-- Re-runnable (IF NOT EXISTS). Nothing is dropped and no row is changed (all three columns are nullable;
-- NULL means "not in the funnel yet").
--
-- contacts.status mirrors the Linear board flow (sourced, qualified, ready_for_review, approved, held): it
-- answers "where is this ticket". The lifecycle is a separate axis that starts when an approved draft is
-- staged to Gmail. lifecycle_stage only moves forward, advanced by advanceLifecycleStage
-- (src/integrations/supabase.ts) as outreach progresses: drafted (Gmail draft staged), sent (the operator's
-- send, detected by intake), replied (inbound reply), positive / meeting (operator outcome gesture),
-- customer (closed; set by hand). ab_log already holds the per-touch history (staged_at, outcome_at); this is
-- the contact-level rollup the CRM view and the sheet export show.
--
-- lifecycle_stage_at   = when the CURRENT stage was entered (moves on every advance).
-- lifecycle_started_at = when the contact entered the funnel; stamped once and never changed.
-- The CHECK applies only when the stage is set. The forward-only guard treats NULL as below every stage, so
-- the first advance always lands.

alter table contacts
  add column if not exists lifecycle_stage text
    check (lifecycle_stage is null or lifecycle_stage in ('drafted','sent','replied','positive','meeting','customer'));
alter table contacts add column if not exists lifecycle_stage_at   timestamptz;
alter table contacts add column if not exists lifecycle_started_at timestamptz;

-- Partial index for the funnel queries (the CRM/Sheet rollup + "who's at stage X"); skips the NULL majority.
create index if not exists contacts_lifecycle_stage_idx on contacts (lifecycle_stage) where lifecycle_stage is not null;
