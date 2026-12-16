-- CHECK constraint: a draft can only be marked sendable if it was approved. Defense in depth.
--
-- Re-runnable: Postgres has no ADD CONSTRAINT IF NOT EXISTS, so a pg_constraint existence guard stands in.
-- Nothing is dropped, no column is added and no row is changed.
--
-- A drafts row's (review_status, send_status) pair is what stands between an operator decision and a
-- Gmail draft being staged. The code already enforces "sendable implies approved" in
-- src/integrations/draft-status.ts (draftPatchForDecision and assertNotSendableUnlessApproved), and
-- setApprovalForContact (src/integrations/supabase.ts) is the only writer of
-- send_status='approved_to_send', setting review_status='approved' in the same UPDATE. This CHECK makes
-- the invariant impossible to break at the row level, so no future code path, manual edit or partial
-- UPDATE can leave a draft flagged sendable without an approved review.
--
-- The predicate mirrors assertNotSendableUnlessApproved exactly: a row is rejected if and only if
-- send_status='approved_to_send' AND review_status<>'approved'. Both columns are NOT NULL (0004), so the
-- CHECK has no NULL gaps. The 'sent' and 'skipped' states stay unconstrained: a sent email keeps its history
-- whatever happens to review_status later. On a database that already holds drafts, confirm no row violates
-- the predicate before applying; the plain validating ADD CONSTRAINT then takes a brief lock.

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'drafts_sendable_requires_approved'
  ) then
    alter table public.drafts
      add constraint drafts_sendable_requires_approved
      check (send_status <> 'approved_to_send' or review_status = 'approved');
  end if;
end $$;
