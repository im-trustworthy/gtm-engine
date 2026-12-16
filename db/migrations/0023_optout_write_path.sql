-- campaign_state 'stopped_optout': a stop status for a prospect who asked not to be contacted.
--
-- contacts.do_not_contact (0001) and its partial index already exist, and every reader that could bring a
-- contact back (the CRM filter, the follow-up due-query, the re-engagement and recycle readers) skips rows
-- with do_not_contact = true. This adds a separate stop status so an opt-out-stopped sequence is
-- distinguishable from a reply stop ('stopped_reply', which counts as a win in outcome learning), a bounce
-- ('stopped_bounce') and an operator hold ('stopped_manual'). Like 'stopped_bounce', re-engagement (which
-- picks up 'timeout') and recycle (which picks up 'closed_no_response' / 'multithread_spawned') never pick it
-- up, and the do_not_contact screen excludes the contact a second time.
--
-- To honour an opt-out, set contacts.do_not_contact = true and, if the contact has a sequence, set its
-- campaign_state.status to 'stopped_optout'.
--
-- Additive: a wider CHECK (Postgres has no MODIFY, so drop and re-add). No new columns.

alter table campaign_state drop constraint if exists campaign_state_status_check;
alter table campaign_state add constraint campaign_state_status_check
  check (status in ('active','stopped_reply','stopped_manual','exhausted','held',
                    'needs_disposition','timeout','closed_no_response','multithread_spawned',
                    'stopped_bounce','stopped_optout'));
