-- drafts.gmail_draft_id: links a drafts row to the Gmail draft staged for it. Additive.
--
-- Re-runnable (IF NOT EXISTS). Nothing is dropped or altered.
--
-- In rollout phases B and C, when the operator approves a prospect, the approval reader stages each
-- approved_to_send email draft as a Gmail DRAFT (it never sends) and records the returned Gmail draft id on
-- the drafts row. Storing it makes staging idempotent: a re-run (or a phase change) does not create a
-- second Gmail draft for the same row, and the database keeps a traceable link to the staged draft. This
-- mirrors sent_emails.gmail_draft_id (0001): a partial UNIQUE index, so one Gmail draft maps to at most one
-- drafts row while the many not-yet-staged rows (NULL) stay unconstrained. Phase A leaves it NULL. The
-- send_status CHECK already allows 'sent' (0004), so recording a detected send needs no constraint change.

alter table drafts add column if not exists gmail_draft_id text;

create unique index if not exists drafts_gmail_draft_uidx
  on drafts (gmail_draft_id) where gmail_draft_id is not null;
