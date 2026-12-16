-- RLS on the tables added since 0002, and pinned search_paths on the helper functions.
--
-- Clears two Supabase security-advisor findings: rls_disabled_in_public (ERROR) and
-- function_search_path_mutable (WARN).
--
-- 0002 enabled RLS on the original seven tables; campaign_state (0013) and run_metrics (0017) were added
-- later without it. The backend reaches Postgres only through the service-role key, which bypasses RLS, so
-- enabling RLS with no policies denies anon/authenticated access without affecting the backend. If a
-- client-side (anon/authenticated) access path is ever added, add explicit policies then.

-- 1) Tables added after 0002.
alter table public.campaign_state enable row level security;
alter table public.run_metrics    enable row level security;

-- 2) Optional pre-migration backups. 0013 and 0014 suggest backing up a populated table before applying
--    them; such copies hold prospect data and must not be readable with the anon key. Lock any that exist
--    (0019 drops them). On a new database none exist and this block does nothing.
do $$
declare
  t text;
begin
  foreach t in array array['drafts_backup_0013', 'campaign_state_backup_0014', 'contacts_backup_0016'] loop
    if to_regclass('public.' || t) is not null then
      execute format('alter table public.%I enable row level security', t);
    end if;
  end loop;
end $$;

-- 3) Pin a non-mutable search_path on the helper functions (defense in depth against search_path
--    injection; clears function_search_path_mutable). All are SECURITY INVOKER and use public tables.
alter function public.gtm_account_identity(text, text, uuid)  set search_path = public, pg_catalog;
alter function public.gtm_apollo_credits_this_month()         set search_path = public, pg_catalog;
alter function public.gtm_conversion_by_tier(integer)         set search_path = public, pg_catalog;
alter function public.gtm_hook_performance(integer)           set search_path = public, pg_catalog;
