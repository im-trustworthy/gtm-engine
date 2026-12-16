-- Database-enforced account identity, so the same company is never stored twice.
--
-- Idempotent and statement-atomic: every step is IF NOT EXISTS or re-runnable, so it is safe whether or not
-- the migration runner wraps it in one transaction (no temp tables, no explicit BEGIN/COMMIT; the
-- destructive DELETE is a single atomic statement).
--
-- Accounts sourced without an Apollo id (from web research, for example) used to be deduplicated by a
-- look-then-write on company_name in application code, which races. This makes a GENERATED account_identity
-- column the sole uniqueness key, so the upsert in src/integrations/supabase.ts deduplicates atomically
-- with onConflict.
--
-- Identity = normalized primary DOMAIN (if present), else normalized COMPANY_NAME, else 'id:'||id.
--
-- Why apollo_account_id loses its UNIQUE constraint: with two unique indexes (apollo_account_id AND
-- account_identity), a company sourced once without an id and later with an id and a domain changes its
-- identity AND collides on apollo_account_id, which raises an uncatchable 23505. With account_identity as the
-- sole unique key, same-domain records always fold together. The remaining edge case is a duplicate row when
-- the same company is first sourced with neither id nor domain and later with both; that produces no error,
-- and it becomes rarer as domain coverage improves. apollo_account_id stays as a non-unique lookup index.
--
-- This DELETEs duplicate rows and re-points their contacts at the surviving row. On a new database there
-- are no duplicates, so those steps do nothing. The order matters: column, re-point, delete, unique index.

-- ── Step 1: the normalization function (single source of truth; IMMUTABLE so a generated column can use it) ──
create or replace function gtm_account_identity(p_domain text, p_company_name text, p_id uuid)
returns text
language sql
immutable
as $$
  select coalesce(
    -- normalized domain: lower/trim, strip protocol, strip path/query, strip leading *. / www.
    nullif(
      regexp_replace(
        regexp_replace(
          regexp_replace(lower(btrim(coalesce(p_domain, ''))), '^[a-z]+://', ''),  -- strip scheme://
          '/.*$', ''),                                                              -- strip /path?query
        '^(\*\.|www\.)+', ''),                                                      -- strip leading *. and www.
      ''),
    -- normalized company name: lower/trim, collapse internal whitespace
    nullif(regexp_replace(lower(btrim(coalesce(p_company_name, ''))), '\s+', ' ', 'g'), ''),
    -- last-resort guard: a row with a blank domain AND a blank name never collapses into a shared bucket
    'id:' || p_id::text
  );
$$;

-- ── Step 2: add the GENERATED STORED identity column (fills itself for every existing row) ──
alter table accounts
  add column if not exists account_identity text
  generated always as (gtm_account_identity(domain, company_name, id)) stored;

-- ── Step 3: demote apollo_account_id from UNIQUE to a plain lookup index (account_identity is now the key) ──
alter table accounts drop constraint if exists accounts_apollo_account_id_key;
create index if not exists accounts_apollo_account_id_idx on accounts (apollo_account_id) where apollo_account_id is not null;

-- ── Step 4: re-point contacts from duplicate account rows to the survivor BEFORE deleting them ──
--   Survivor per identity = prefer a row WITH an Apollo id, else the oldest.
--   The FK is ON DELETE SET NULL, so contacts must be re-pointed first or they lose their account.
with ranked as (
  select id, account_identity,
    first_value(id) over (
      partition by account_identity
      order by (apollo_account_id is not null) desc, created_at asc, id asc
    ) as keep_id
  from accounts
), dups as (select id as dup_id, keep_id from ranked where id <> keep_id)
update contacts c
set account_id = d.keep_id, updated_at = now()
from dups d
where c.account_id = d.dup_id;

-- ── Step 5: delete the duplicate account rows (single atomic statement) ──
with ranked as (
  select id, account_identity,
    first_value(id) over (
      partition by account_identity
      order by (apollo_account_id is not null) desc, created_at asc, id asc
    ) as keep_id
  from accounts
), dups as (select id as dup_id from ranked where id <> keep_id)
delete from accounts a using dups d where a.id = d.dup_id;

-- ── Step 6: the sole uniqueness key; account_identity is never null (the 'id:'||id guard) ──
create unique index if not exists accounts_identity_uidx on accounts (account_identity);
