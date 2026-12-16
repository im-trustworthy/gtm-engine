-- gtm_append_learnings: atomic, race-free append of a new learnings version.
--
-- Appending a learnings version used to be two separate PostgREST calls (demote the active row, insert the
-- new active row) with the version computed client-side (max+1). Two writers share the table on overlapping
-- schedules (the nightly brief and the requests lane's coaching), and their interleavings lose data in two ways:
--   1. NO ACTIVE ROW: A demotes and inserts v42; B, working from a stale read, demotes A's fresh v42, then
--      B's insert of its own v42 trips learnings_version_uidx. Now no row is active: every
--      getActiveLearnings() returns null, agents run without learnings, and the next writer rebuilds from {}.
--   2. LOST UPDATE (no constraint trips): B reads the active content BEFORE A's append lands, then wins
--      version max+1 AFTER it, so B's row is missing everything A just wrote.
--
-- This function does read-version, demote and insert in one transaction, serialized by a transaction-scoped
-- advisory lock, with an optimistic-concurrency check: the caller passes the version its content was BUILT
-- from (expected_parent_version); on a mismatch nothing is written and -1 is returned, so the caller
-- re-reads, re-merges and retries (appendLearningsWithRetry in src/integrations/supabase.ts). Atomicity
-- prevents (1); the version check plus the caller's re-merge prevents (2); the advisory lock makes the
-- second writer WAIT for the first to commit instead of tripping the unique index.
--
-- SECURITY INVOKER with a pinned search_path, following 0018 (the only client is the service-role key,
-- which has full table rights).

create or replace function public.gtm_append_learnings(
  expected_parent_version integer,
  new_content jsonb,
  new_summary text default null,
  new_written_by text default 'PM',
  new_source_run_id uuid default null
) returns integer
language plpgsql
security invoker
set search_path = public, pg_catalog
as $$
declare
  cur integer;
  next_version integer;
begin
  -- Serialize concurrent appends: the second writer blocks here until the first COMMITS (xact-scoped lock),
  -- so it always sees the winner's version in the check below — never a unique-index race.
  perform pg_advisory_xact_lock(hashtext('gtm_learnings_append'));

  select coalesce(max(version), 0) into cur from learnings;
  if cur is distinct from expected_parent_version then
    return -1; -- stale parent: caller re-reads the fresh row, re-merges its delta, retries
  end if;

  update learnings set is_active = false where is_active = true;
  next_version := cur + 1;
  insert into learnings (version, content, summary, is_active, approval_status, written_by, source_run_id)
  values (next_version, new_content, new_summary, true, 'approved', coalesce(new_written_by, 'PM'), new_source_run_id);
  return next_version;
end;
$$;
