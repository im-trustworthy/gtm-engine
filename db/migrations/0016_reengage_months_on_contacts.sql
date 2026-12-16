-- The AE's re-engagement window, stored on the contact. Additive.
--
-- Re-runnable (IF NOT EXISTS).
--
-- The re-engage window (1–3 months) is the AE's per-lead call, made from the same trigger-horizon judgment
-- it already applies at qualify time. Like the cadence columns (0015) it is captured once at qualify and
-- stored on the contact, the row that survives from qualify to the operator's manual send. When the
-- sequence starts, igniteOrAnchorCampaign copies both values onto campaign_state (whose re_engage_months and
-- re_engage_rationale columns exist since 0014); the exhaustion sweep reads campaign_state.
-- Both nullable: NULL means the tier-driven default (A→1, B→2, C→3 months).

alter table contacts add column if not exists re_engage_months   int;   -- AE per-lead re-engage window (1..3); null means the tier default
alter table contacts add column if not exists re_engage_rationale text;  -- why this window (shown on the Timeout reminder)
