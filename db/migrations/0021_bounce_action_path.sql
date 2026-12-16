-- Make delivery bounces actionable: record the dead address and stop the sequence.
--
-- Gmail intake already classifies bounces (isNonHumanReply / isBounceReply); this adds the database surface
-- to act on one, so a bounced first touch never gets follow-ups staged against the same dead address.
--
-- 1. contacts.email_bounced_at — when a delivery bounce was first detected for this contact's work_email.
--    NULL means the address is not known to be bad. Written once (the first bounce wins; the timestamp is the
--    detection record). resolveRecipientEmail refuses to stage to a known-dead address, and the card shows it.
-- 2. campaign_state 'stopped_bounce' — a separate stop status, so a bounce-stopped sequence is distinguishable
--    from a reply stop ('stopped_reply' counts as a win in outcome learning) and from an operator hold
--    ('stopped_manual'). Re-engagement (which picks up 'timeout') and recycle (which picks up
--    'closed_no_response') never pick it up; the operator decides from the flagged card.
--
-- Additive: one nullable column and a wider CHECK (Postgres has no MODIFY, so drop and re-add).

alter table contacts add column if not exists email_bounced_at timestamptz;

alter table campaign_state drop constraint if exists campaign_state_status_check;
alter table campaign_state add constraint campaign_state_status_check
  check (status in ('active','stopped_reply','stopped_manual','exhausted','held',
                    'needs_disposition','timeout','closed_no_response','multithread_spawned',
                    'stopped_bounce'));
