// Apollo integration — REST.
//
// PAID ACCESS: the engine has paid Apollo access bounded by a credit budget, so agents may use any useful
// endpoint to get the information they need. People Search (/mixed_people/api_search) is FREE; the
// other endpoints below COST CREDITS (Company Search, Org Enrich, Job Postings, Complete Org Info,
// News, Person Details, People Match + bulk). These functions are pure REST wrappers — they do NOT
// enforce the budget. The run-scoped CreditAccountant (src/agents/credit-accountant.ts), invoked by the
// in-process tools, meters every credit-costing call against the per-run and monthly ceilings (config)
// and writes the apollo_credit_ledger. Each function notes its credit cost so the tool charges correctly.
//
// SAFETY: no sequence-activation / auto-send / emailer-campaign function exists here, by design — the
// engine never sends. Endpoints follow Apollo's documented REST API; response shapes can
// drift, so the calibration run (prompts/calibration.md) records the verified specifics.

import { resilientFetch, type RetryMode } from './http';

const APOLLO_BASE = 'https://api.apollo.io/api/v1';

function apolloKey(): string {
  const k = process.env.APOLLO_API_KEY;
  if (!k) throw new Error('APOLLO_API_KEY not set (required for live sourcing)');
  return k;
}

// POSTs hit BOTH free (People Search) and credit-consuming (People/Org Match) endpoints, and Apollo may
// charge before a 5xx/timeout reaches us — so CHARGING POSTs retry at-most-once (429 only) to never
// double-charge. FREE, idempotent POSTs (People Search) opt into full retry (timeout/5xx too) + a tighter
// per-attempt timeout via `opts`, so a transient Apollo stall recovers instead of hanging until the
// caller's timeout kills the run. Defaults preserve the charging-POST contract.
async function apolloPost(
  path: string,
  body: Record<string, unknown>,
  opts?: { mode?: RetryMode; timeoutMs?: number },
): Promise<any> {
  let res: Response;
  try {
    res = await resilientFetch(
      `${APOLLO_BASE}${path}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': apolloKey() },
        body: JSON.stringify(body),
      },
      { label: `Apollo POST ${path}`, timeoutMs: opts?.timeoutMs ?? 60_000, mode: opts?.mode ?? 'at-most-once' }, // never hang (>30s calls)
    );
  } catch (e) {
    throw new Error(`Apollo ${path} request failed/timed out: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Apollo ${path} ${res.status}: ${text.slice(0, 300)}`);
  }
  return res.json();
}

// Every GET endpoint used here (Org Enrich, Complete Org Info, Job Postings, Person Details) COSTS a
// credit — Apollo may charge before a 5xx/timeout reaches us — so GETs also retry at-most-once (429 only,
// definitively pre-charge) to never double-charge. (GET ≠ free here; the credit cost, not the verb, sets
// the policy.)
async function apolloGet(path: string): Promise<any> {
  let res: Response;
  try {
    res = await resilientFetch(
      `${APOLLO_BASE}${path}`,
      { method: 'GET', headers: { 'Content-Type': 'application/json', 'X-Api-Key': apolloKey() } },
      { label: `Apollo GET ${path}`, timeoutMs: 60_000, mode: 'at-most-once' },
    );
  } catch (e) {
    throw new Error(`Apollo ${path} request failed/timed out: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Apollo ${path} ${res.status}: ${text.slice(0, 300)}`);
  }
  return res.json();
}

/** A numeric range filter ({min,max}); either bound optional. */
export interface NumRange {
  min?: number;
  max?: number;
}

export interface PeopleSearchParams {
  personTitles?: string[];
  personSeniorities?: string[];
  /** Strip noise (recruiters, reps pitching us) — Apollo person_not_titles. */
  personNotTitles?: string[];
  personLocations?: string[];
  organizationNumEmployeesRanges?: string[];
  organizationKeywordTags?: string[];
  organizationLocations?: string[];
  /** Target a SPECIFIC company by its DOMAIN(s) — the FREE, precise way to find people AT a named
   *  company (e.g. ['northwind.example'] for Northwind Labs). Find the domain via web if unknown. */
  organizationDomains?: string[];
  /** Target by Apollo org id (free filter) — but ids only come from the credit-costing Organization
   *  Search, so prefer organizationDomains for credit-free company targeting. */
  organizationIds?: string[];
  organizationHeadcountGrowthMonths?: number;
  organizationHeadcountGrowthMinPct?: number;
  // ── "why now" signal filters (all FREE People Search params; toolkit signal taxonomy) ──
  /** Funding-stage codes — just-raised = budget + growth mandate (a strong buying trigger). */
  organizationLatestFundingStages?: string[];
  /** Hiring signal — companies hiring these roles are staffing the function that buys from the seller. */
  organizationJobTitles?: string[];
  /** Number of open roles range (hiring intensity). */
  organizationNumJobsRange?: NumRange;
  /** Founded-year range — newer brands building from scratch are receptive. */
  organizationFoundedYearRange?: NumRange;
  /** Technographic — uses a tool that signals fit. */
  technologyUids?: string[];
  /** Revenue band (budget proxy). */
  revenueRange?: NumRange;
  qKeywords?: string;
  perPage?: number;
  page?: number;
}

/** Include a {min,max} range in the body only if at least one bound is set. */
function range(r?: NumRange): Record<string, number> | undefined {
  if (!r || (r.min == null && r.max == null)) return undefined;
  const o: Record<string, number> = {};
  if (r.min != null) o.min = r.min;
  if (r.max != null) o.max = r.max;
  return o;
}

export interface ApolloPerson {
  id: string;
  firstName: string;
  maskedLastName: string;
  title: string;
  hasEmail: boolean;
  organizationName: string;
  organizationDomain?: string;
  /** Real LinkedIn profile URL — People Search returns linkedin_url FREE (no enrichment/spend). */
  linkedinUrl?: string;
}

/** Free People Search. Returns masked names + has_email + id — no emails. */
export async function searchPeople(params: PeopleSearchParams): Promise<ApolloPerson[]> {
  const body: Record<string, unknown> = {
    person_titles: params.personTitles,
    person_seniorities: params.personSeniorities,
    person_not_titles: params.personNotTitles,
    person_locations: params.personLocations,
    organization_num_employees_ranges: params.organizationNumEmployeesRanges,
    q_organization_keyword_tags: params.organizationKeywordTags,
    organization_locations: params.organizationLocations,
    q_organization_domains_list: params.organizationDomains,
    organization_ids: params.organizationIds,
    // Signal-filter param names follow grounding/apollo-toolkit.md. Apollo ignores unknown keys
    // (no 422), so a mis-named filter degrades to a no-op, never a fabricated hook (the Drafter
    // independently verifies + cites every prospect fact). organization_latest_funding_stage_cd may be
    // org-enrich-only rather than a People Search param; if it no-ops, the funding trigger comes from the
    // SDR's web verification, not this filter.
    organization_latest_funding_stage_cd: params.organizationLatestFundingStages,
    q_organization_job_titles: params.organizationJobTitles,
    currently_using_any_of_technology_uids: params.technologyUids,
    q_keywords: params.qKeywords,
    per_page: params.perPage ?? 25,
    page: params.page ?? 1,
  };
  // Range filters — only included when a bound is set (the documented {min,max} shape).
  const numJobs = range(params.organizationNumJobsRange);
  if (numJobs) body.organization_num_jobs_range = numJobs;
  const founded = range(params.organizationFoundedYearRange);
  if (founded) body.organization_founded_year_range = founded;
  const revenue = range(params.revenueRange);
  if (revenue) body.revenue_range = revenue;
  if (params.organizationHeadcountGrowthMonths) {
    body.organization_headcount_growth_past_n_months = params.organizationHeadcountGrowthMonths;
    if (params.organizationHeadcountGrowthMinPct != null) {
      body.organization_headcount_growth_range = { min: params.organizationHeadcountGrowthMinPct };
    }
  }
  // Apollo deprecated /mixed_people/search (422). The current API-optimized, credit-free people
  // search is /mixed_people/api_search (per Apollo's API docs).
  // FREE + idempotent → full retry (timeout/5xx) on a tighter 45s/attempt clock so a transient stall
  // recovers within the SDR's budget instead of hanging to the agent's hard kill.
  const json = await apolloPost('/mixed_people/api_search', body, { mode: 'idempotent', timeoutMs: 45_000 });
  const people = (json.people ?? json.contacts ?? []) as any[];
  return people.map((p) => ({
    id: p.id,
    firstName: p.first_name ?? '',
    maskedLastName: p.last_name_obfuscated ?? p.last_name ?? '',
    title: p.title ?? '',
    hasEmail: p.has_email === true,
    organizationName: p.organization?.name ?? p.organization_name ?? '',
    organizationDomain: p.organization?.primary_domain ?? p.organization?.website_url,
    // The profile URL field name is read defensively (linkedin_url, then linkedin) in case the live
    // response nests or renames it. People Search returns it FREE.
    linkedinUrl: p.linkedin_url ?? p.linkedin ?? undefined,
  }));
}

// ── Credit-costing endpoints (paid full access) — each notes its cost; the CreditAccountant meters it ──

export interface CompanySearchParams {
  /** Company name / keyword(s) — the name→domain resolver: returns the org id + primary domain. */
  qOrganizationName?: string;
  organizationNumEmployeesRanges?: string[];
  organizationLocations?: string[];
  organizationKeywordTags?: string[];
  perPage?: number;
  page?: number;
}
export interface ApolloCompany {
  id: string;
  name: string;
  domain?: string;
  websiteUrl?: string;
  estimatedNumEmployees?: number;
  industry?: string;
  shortDescription?: string;
}

/** Company/Organization Search (/mixed_companies/search). COSTS 1 credit/request. The primary
 *  name→DOMAIN resolver — pass a company name, get back the org id + primary_domain + firmographics. */
export async function companySearch(params: CompanySearchParams): Promise<ApolloCompany[]> {
  const body: Record<string, unknown> = {
    q_organization_name: params.qOrganizationName,
    organization_num_employees_ranges: params.organizationNumEmployeesRanges,
    organization_locations: params.organizationLocations,
    q_organization_keyword_tags: params.organizationKeywordTags,
    per_page: params.perPage ?? 10,
    page: params.page ?? 1,
  };
  const json = await apolloPost('/mixed_companies/search', body);
  const orgs = (json.organizations ?? json.accounts ?? json.companies ?? []) as any[];
  return orgs.map((o) => ({
    id: o.id,
    name: o.name ?? '',
    domain: o.primary_domain ?? o.domain,
    websiteUrl: o.website_url,
    estimatedNumEmployees: o.estimated_num_employees,
    industry: o.industry,
    shortDescription: o.short_description,
  }));
}

/** Organization Enrich (GET /organizations/enrich?domain=) by domain. COSTS 1 credit. Full firmographics. */
export async function orgEnrich(domain: string): Promise<Record<string, unknown> | null> {
  const json = await apolloGet(`/organizations/enrich?domain=${encodeURIComponent(domain)}`);
  return (json.organization ?? null) as Record<string, unknown> | null;
}

/** Bulk Organization Enrich (/organizations/bulk_enrich). COSTS 1 credit PER domain (caller charges N). */
export async function bulkOrgEnrich(domains: string[]): Promise<Array<Record<string, unknown>>> {
  const json = await apolloPost('/organizations/bulk_enrich', { domains });
  return (json.organizations ?? []) as Array<Record<string, unknown>>;
}

/** Complete Organization Info (/organizations/{id}). COSTS 1 credit. Full org record by Apollo org id. */
export async function completeOrgInfo(organizationId: string): Promise<Record<string, unknown> | null> {
  const json = await apolloGet(`/organizations/${encodeURIComponent(organizationId)}`);
  return (json.organization ?? null) as Record<string, unknown> | null;
}

export interface JobPosting {
  title?: string;
  url?: string;
  city?: string;
  state?: string;
  country?: string;
  postedAt?: string;
}
/** Organization Job Postings (/organizations/{id}/job_postings). COSTS 1 credit. Hiring-signal detail. */
export async function orgJobPostings(organizationId: string): Promise<JobPosting[]> {
  const json = await apolloGet(`/organizations/${encodeURIComponent(organizationId)}/job_postings`);
  const postings = (json.organization_job_postings ?? json.job_postings ?? []) as any[];
  return postings.map((j) => ({
    title: j.title,
    url: j.url,
    city: j.city,
    state: j.state,
    country: j.country,
    postedAt: j.posted_at ?? j.last_seen_at,
  }));
}

export interface NewsSearchParams {
  qKeywords?: string;
  organizationIds?: string[];
  perPage?: number;
  page?: number;
}
export interface NewsArticle {
  title?: string;
  url?: string;
  publishedAt?: string;
  source?: string;
}
/** News Articles Search (/news_articles/search). COSTS 1 credit. "Why-now" news for an org/keywords. */
export async function newsSearch(params: NewsSearchParams): Promise<NewsArticle[]> {
  const body: Record<string, unknown> = {
    q_keywords: params.qKeywords,
    organization_ids: params.organizationIds,
    per_page: params.perPage ?? 10,
    page: params.page ?? 1,
  };
  const json = await apolloPost('/news_articles/search', body);
  const articles = (json.news_articles ?? json.articles ?? []) as any[];
  return articles.map((a) => ({
    title: a.title,
    url: a.url,
    publishedAt: a.published_at ?? a.date,
    source: a.source ?? a.publisher,
  }));
}

/** Person Details (/people/{id}). COSTS 1 credit. Full person record by Apollo person id. */
export async function personDetails(personId: string): Promise<Record<string, unknown> | null> {
  const json = await apolloGet(`/people/${encodeURIComponent(personId)}`);
  return (json.person ?? null) as Record<string, unknown> | null;
}

/**
 * Enrich a single contact's email (People Match, /people/match). COSTS 1 credit (0 if no match).
 * Used by the PM enrich.ts path AND exposed to agents as a budgeted tool. Revealing an email is data
 * acquisition, NOT sending — the no-send invariant is unaffected.
 */
export async function enrichEmail(apolloContactId: string): Promise<{ email: string | null; fullName: string | null; creditsSpent: number }> {
  const json = await apolloPost('/people/match', { id: apolloContactId, reveal_personal_emails: false });
  const email = json.person?.email ?? null;
  // The match also returns the REAL full name (free — the credit is for the work email). Captured so the
  // approval dossier can un-mask the search-time masked last name. creditsSpent stays email-based.
  const fullName = (json.person?.name as string | undefined)?.trim() || null;
  return { email, fullName, creditsSpent: email ? 1 : 0 };
}

// NOTE: Bulk People Match (/people/bulk_match) is intentionally NOT wrapped — Apollo's bulk `details[].id`
// is a caller correlation key, not the Apollo person-lookup id that single /people/match accepts, so a
// naive bulk-by-id would charge credits for zero reveals. Agents loop the single apollo_email_match
// instead. A bulk wrapper is safe only once the correct request shape is verified.

// NOTE: no sequence / emailer-campaign / auto-send function exists here, by design.
