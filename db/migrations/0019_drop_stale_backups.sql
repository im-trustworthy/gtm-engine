-- Drop the optional pre-migration backup tables once the migrations they protected are verified.
--
-- 0013 and 0014 suggest copying a populated table before applying them (drafts_backup_0013,
-- campaign_state_backup_0014; contacts_backup_0016 follows the same naming). The copies hold prospect data
-- and nothing reads them, so they are removed for data minimization; the live tables hold the current data.
-- Idempotent via IF EXISTS. On a new database none of these tables exist and this does nothing.

drop table if exists public.drafts_backup_0013;
drop table if exists public.campaign_state_backup_0014;
drop table if exists public.contacts_backup_0016;
