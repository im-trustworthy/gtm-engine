-- Separate "never sent" from "sent and ignored" in hook learning.
--
-- ab_log records a row per STAGED draft (outcome defaults to 'no_reply'), and gtm_hook_performance (0008)
-- computed reply_rate over ALL staged rows. But the operator sends only some of the staged drafts by hand,
-- so a draft that was never sent dragged a hook's reply_rate down exactly like a sent email that got no
-- reply. Those are different signals: "never sent" is an artifact of what was staged, "sent, no reply" is a
-- real negative. drafts already carries send_status/sent_at (stamped when intake detects the operator's
-- send: markEmailDraftSent / markSocialDraftSent); this projects that sent axis onto ab_log so the rates can
-- use the SENT count as the denominator.
--
-- 1. ab_log.sent_at — when the touch this row logs was actually sent (NULL = staged but not sent). Written
--    going forward by the send reconcilers (stampAbLogSentFromDrafts, same match keys as the drafts update)
--    and backfilled once here from already-sent drafts.
-- 2. gtm_hook_performance / gtm_conversion_by_tier — reply_rate/positive_rate are now computed over
--    total_sent (nullif gives NULL when nothing has been sent yet, so a never-sent hook reads "—", not "0%").
--    total_staged and the staged-denominator rates are KEPT as *_staged columns (the low-sample directional
--    view the analyst still cites). reply_count/positive_count count only SENT rows, so a rate can never
--    exceed 100%.
--
-- Additive and re-runnable: one nullable column, an idempotent backfill (fills only NULLs), and the two
-- functions dropped and recreated. Dropping a function removes its 0018 search_path pin, so both new
-- bodies pin it again inline.

-- ── 1. The sent axis on ab_log. ──────────────────────────────────────────────────────────────────────────
alter table ab_log add column if not exists sent_at timestamptz;
-- Partial index over sent rows only — the hook/tier aggregates filter on sent_at is not null.
create index if not exists ab_log_sent_at_idx on ab_log (sent_at desc) where sent_at is not null;

-- ── 2. One-time backfill from already-sent drafts. ───────────────────────────────────────────────────────
-- Match keys: (contact_id, channel, touch_number, variant_id) — the exact per-touch/per-variant identity
-- (drafts_identity_uidx is contact_id, channel, variant_id, touch_number), so one ab_log row maps to exactly
-- one drafts row and a Touch-1 A/B pair can't cross-fill each other. Deliberately NOT joined on subject: a
-- follow-up's drafts.subject is the threaded "Re: <Touch-1 subject>" while its ab_log.subject is stored
-- stripped, so a subject join would MISS every follow-up. Idempotent: fills only rows still NULL (a re-run,
-- or a later run after more sends, adds only what's newly sendable and never overwrites a stamped value).
update ab_log a
set sent_at = d.sent_at
from drafts d
where a.sent_at is null
  and d.send_status = 'sent'
  and d.sent_at is not null
  and d.contact_id = a.contact_id
  and d.channel = a.channel
  and d.touch_number = a.touch_number
  and d.variant_id is not distinct from a.variant_id;

-- ── 3. Hook performance — sent-denominator primary rates, staged rates kept as the directional view. ──────
-- DROP first: this adds OUT columns (total_sent and the *_staged rates), and Postgres refuses to change an
-- existing function's return type via CREATE OR REPLACE ("cannot change return type of existing function").
-- The only caller is the service-role backend (getHookPerformance), so the momentary drop is safe. The new
-- body pins search_path again (the 0018 pin is removed with the drop).
drop function if exists gtm_hook_performance(int);
create or replace function gtm_hook_performance(window_days int default 30)
returns table (
  hook_id text,
  variant_id text,
  channel text,
  total_staged bigint,
  total_sent bigint,
  reply_count bigint,
  positive_count bigint,
  reply_rate numeric,           -- % of SENT that got any reply (reply|positive|meeting); NULL until something sent
  positive_rate numeric,        -- % of SENT that were positive|meeting; NULL until something sent
  reply_rate_staged numeric,    -- staged-denominator view (directional; lowered by never-sent drafts)
  positive_rate_staged numeric
)
language sql
stable
set search_path = public, pg_catalog
as $$
  select
    a.hook_id,
    a.variant_id,
    a.channel,
    count(*) as total_staged,
    count(*) filter (where a.sent_at is not null) as total_sent,
    -- numerators counted over SENT rows only, so a rate can never exceed 100%.
    count(*) filter (where a.sent_at is not null and a.outcome in ('reply','positive','meeting')) as reply_count,
    count(*) filter (where a.sent_at is not null and a.outcome in ('positive','meeting')) as positive_count,
    round(100.0 * count(*) filter (where a.sent_at is not null and a.outcome in ('reply','positive','meeting')) / nullif(count(*) filter (where a.sent_at is not null), 0), 1) as reply_rate,
    round(100.0 * count(*) filter (where a.sent_at is not null and a.outcome in ('positive','meeting')) / nullif(count(*) filter (where a.sent_at is not null), 0), 1) as positive_rate,
    round(100.0 * count(*) filter (where a.outcome in ('reply','positive','meeting')) / nullif(count(*), 0), 1) as reply_rate_staged,
    round(100.0 * count(*) filter (where a.outcome in ('positive','meeting')) / nullif(count(*), 0), 1) as positive_rate_staged
  from ab_log a
  where a.staged_at >= now() - (window_days || ' days')::interval
  group by a.hook_id, a.variant_id, a.channel
  order by reply_rate desc nulls last, total_sent desc, total_staged desc;
$$;

-- ── 4. Conversion by tier — same sent-denominator treatment, staged rates kept. ──────────────────────────
-- DROP first for the same return-type reason as gtm_hook_performance above (adds total_sent + *_staged cols).
drop function if exists gtm_conversion_by_tier(int);
create or replace function gtm_conversion_by_tier(window_days int default 30)
returns table (
  tier text,
  total_staged bigint,
  total_sent bigint,
  reply_count bigint,
  positive_count bigint,
  reply_rate numeric,
  positive_rate numeric,
  reply_rate_staged numeric,
  positive_rate_staged numeric
)
language sql
stable
set search_path = public, pg_catalog
as $$
  select
    c.tier,
    count(a.id) as total_staged,
    count(a.id) filter (where a.sent_at is not null) as total_sent,
    count(a.id) filter (where a.sent_at is not null and a.outcome in ('reply','positive','meeting')) as reply_count,
    count(a.id) filter (where a.sent_at is not null and a.outcome in ('positive','meeting')) as positive_count,
    round(100.0 * count(a.id) filter (where a.sent_at is not null and a.outcome in ('reply','positive','meeting')) / nullif(count(a.id) filter (where a.sent_at is not null), 0), 1) as reply_rate,
    round(100.0 * count(a.id) filter (where a.sent_at is not null and a.outcome in ('positive','meeting')) / nullif(count(a.id) filter (where a.sent_at is not null), 0), 1) as positive_rate,
    round(100.0 * count(a.id) filter (where a.outcome in ('reply','positive','meeting')) / nullif(count(a.id), 0), 1) as reply_rate_staged,
    round(100.0 * count(a.id) filter (where a.outcome in ('positive','meeting')) / nullif(count(a.id), 0), 1) as positive_rate_staged
  from ab_log a
  join contacts c on a.contact_id = c.id
  where a.staged_at >= now() - (window_days || ' days')::interval and c.tier is not null
  group by c.tier
  order by c.tier;
$$;
