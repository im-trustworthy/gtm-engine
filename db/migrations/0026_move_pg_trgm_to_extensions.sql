-- Move pg_trgm out of the public schema (Supabase lint 0014_extension_in_public).
-- pg_trgm is relocatable; accounts_company_name_trgm_idx binds to the operator class by OID and is unaffected.
-- Supabase projects ship an `extensions` schema; on plain Postgres create it first.
alter extension pg_trgm set schema extensions;
