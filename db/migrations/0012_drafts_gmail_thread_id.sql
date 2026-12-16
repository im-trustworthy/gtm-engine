-- drafts.gmail_thread_id: the Gmail thread each staged draft belongs to. Additive.
--
-- Re-runnable (IF NOT EXISTS). Nothing is dropped or altered and no row is changed (the column is nullable).
--
-- The follow-up engine must stop as soon as a prospect replies. Matching a reply by sender address does not
-- work while contacts.work_email is still NULL (it is filled only after an email reveal), so the Gmail
-- THREAD is the key instead: Gmail assigns a threadId to every draft when it is created, and staging records
-- it here. A prospect's reply lands on that same thread, so findContactByThreadId(reply.threadId) attributes
-- it without a revealed email address.
--
-- Not unique: follow-ups are staged in the original thread, so several draft rows (touches 1, 2, 3 and the
-- two A/B variants of touch 1) share one gmail_thread_id. A reply on the thread maps to the one contact
-- those drafts belong to. Phase A leaves this NULL.

alter table drafts add column if not exists gmail_thread_id text;

create index if not exists drafts_gmail_thread_id_idx
  on drafts (gmail_thread_id) where gmail_thread_id is not null;
