// Pure mirror of db/migrations/0005's `gtm_account_identity` SQL function — used to group THIS RUN'S
// qualified leads by COMPANY IDENTITY in-memory (one ticket per company, GTM_ACCOUNT_TICKETS), so two
// SDR segments that mint DIFFERENT local accountRefs for the SAME real company still fold into one Linear
// ticket tonight — exactly like the DB's `account_identity` generated column folds duplicate account ROWS.
//
// Semantics MUST match the SQL function exactly (same regex steps, same precedence: domain → company name →
// fallback), or "the same company" in Postgres and "the same company" in the pipeline could disagree —
// see db/migrations/0005 for the canonical definition this mirrors.
//
// SAFETY: pure. No I/O.

/**
 * Normalize a domain the way `gtm_account_identity` does: lower/trim, strip a leading `scheme://`, strip
 * any trailing `/path?query`, strip a leading run of `*.`/`www.`. Returns null for a blank/undefined input
 * (matches the SQL's `nullif`).
 */
export function normalizeDomainIdentity(domain: string | null | undefined): string | null {
  const lowered = (domain ?? '').trim().toLowerCase();
  if (!lowered) return null;
  const noScheme = lowered.replace(/^[a-z]+:\/\//, '');
  const noPath = noScheme.replace(/\/.*$/, '');
  const noPrefix = noPath.replace(/^(?:\*\.|www\.)+/, '');
  return noPrefix || null;
}

/**
 * Normalize a company name the way `gtm_account_identity` does: lower/trim, collapse every internal
 * whitespace run to a single space. Returns null for a blank/undefined input.
 */
export function normalizeNameIdentity(name: string | null | undefined): string | null {
  const collapsed = (name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  return collapsed || null;
}

/**
 * The identity a group of leads folds under: normalized domain → else normalized company name → else
 * `id:<fallbackId>` — the SQL's blank-domain-AND-blank-name guard, so a name/domain-less account never
 * silently collapses into another one. `fallbackId` need not be a real DB id here (grouping happens BEFORE
 * any account row exists) — it only has to be STABLE per candidate account within one run, e.g. the local
 * accountRef, so two genuinely-unidentified accounts still land in distinct groups.
 */
export function accountIdentity(domain: string | null | undefined, companyName: string | null | undefined, fallbackId: string): string {
  return normalizeDomainIdentity(domain) ?? normalizeNameIdentity(companyName) ?? `id:${fallbackId}`;
}
