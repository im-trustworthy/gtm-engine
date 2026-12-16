-- Outcome-learning readers: hook and tier reply rates computed in the database. Additive.
--
-- Re-runnable (create or replace / IF NOT EXISTS). Nothing is dropped or altered.
--
-- ab_log records every staged hook and variant (outcome defaults to 'no_reply'). Once intake records
-- replies ('reply' / 'positive' / 'meeting'), these server-side aggregates turn the log into ranked hook
-- performance that the analyst writes into learnings and the AE and Drafter use. Like
-- gtm_apollo_credits_this_month (0006) they are database aggregates, so PostgREST cannot truncate the scan
-- and the grouping happens server-side. With no replies yet every rate is 0. "reply" counts any outcome
-- other than no_reply; "positive" counts positive and meeting.
-- (0022 replaces both functions with versions that divide by sent rather than staged messages.)

create index if not exists ab_log_staged_at_idx on ab_log (staged_at desc);
create index if not exists ab_log_hook_idx on ab_log (hook_id, variant_id, channel);

create or replace function gtm_hook_performance(window_days int default 30)
returns table (
  hook_id text,
  variant_id text,
  channel text,
  total_staged bigint,
  reply_count bigint,
  positive_count bigint,
  reply_rate numeric,
  positive_rate numeric
)
language sql
stable
as $$
  select
    a.hook_id,
    a.variant_id,
    a.channel,
    count(*) as total_staged,
    count(*) filter (where a.outcome in ('reply','positive','meeting')) as reply_count,
    count(*) filter (where a.outcome in ('positive','meeting')) as positive_count,
    round(100.0 * count(*) filter (where a.outcome in ('reply','positive','meeting')) / nullif(count(*), 0), 1) as reply_rate,
    round(100.0 * count(*) filter (where a.outcome in ('positive','meeting')) / nullif(count(*), 0), 1) as positive_rate
  from ab_log a
  where a.staged_at >= now() - (window_days || ' days')::interval
  group by a.hook_id, a.variant_id, a.channel
  order by reply_rate desc nulls last, total_staged desc;
$$;

create or replace function gtm_conversion_by_tier(window_days int default 30)
returns table (
  tier text,
  total_staged bigint,
  reply_count bigint,
  positive_count bigint,
  reply_rate numeric,
  positive_rate numeric
)
language sql
stable
as $$
  select
    c.tier,
    count(a.id) as total_staged,
    count(a.id) filter (where a.outcome in ('reply','positive','meeting')) as reply_count,
    count(a.id) filter (where a.outcome in ('positive','meeting')) as positive_count,
    round(100.0 * count(a.id) filter (where a.outcome in ('reply','positive','meeting')) / nullif(count(a.id), 0), 1) as reply_rate,
    round(100.0 * count(a.id) filter (where a.outcome in ('positive','meeting')) / nullif(count(a.id), 0), 1) as positive_rate
  from ab_log a
  join contacts c on a.contact_id = c.id
  where a.staged_at >= now() - (window_days || ' days')::interval and c.tier is not null
  group by c.tier
  order by c.tier;
$$;
