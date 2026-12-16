-- The AE's per-lead touch plan, stored on the contact. Additive.
--
-- Re-runnable (IF NOT EXISTS).
--
-- Cadence is the AE's per-lead call (driven by how time-sensitive the trigger is). It is captured once at
-- qualify time and stored on the contact, like assigned_hook_id and assigned_channel, because the contact
-- row is what survives from qualify to the operator's manual send days later. When the sequence starts,
-- igniteOrAnchorCampaign copies these values onto the new campaign_state row (0014), and the scheduler reads
-- campaign_state. All nullable: NULL means the engine default (GTM_CADENCE_DAYS=6, GTM_FOLLOWUP_MAX_TOUCHES=3).

alter table contacts add column if not exists cadence_days      int;     -- AE per-lead pace; null means the config default (6)
alter table contacts add column if not exists max_touches       int;     -- AE per-lead touches; null means the config default (3)
alter table contacts add column if not exists touch_angles      text[];  -- per-touch angle plan (shown on the ticket)
alter table contacts add column if not exists cadence_rationale text;     -- why this pace (shown on the reminder)
