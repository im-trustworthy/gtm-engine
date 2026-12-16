// In-process SDK tools the worker agents may call (the code-enforced tool surface).
//
// Agents get free People Search PLUS the credit-costing Apollo endpoints (Company Search/name→domain,
// Org Enrich, Job Postings, News, Person Details, Email Match), each metered by the run-scoped
// CreditAccountant against the per-run + monthly ceilings (GTM_APOLLO_RUN_CREDIT_BUDGET /
// GTM_APOLLO_MONTHLY_CREDIT_BUDGET).
// makeApolloCreditTools(accountant) builds the metered tools bound to THIS run's budget; the free
// People Search tool is static. Send/sequence/emailer endpoints are NOT wrapped here and stay blocked
// at the guardrail. Web search/fetch are built-in Claude Code tools, allowlisted per agent.

import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import {
  searchPeople,
  companySearch,
  orgEnrich,
  bulkOrgEnrich,
  completeOrgInfo,
  orgJobPostings,
  newsSearch,
  personDetails,
  enrichEmail,
} from '../integrations/apollo';
import type { CreditAccountant } from './credit-accountant';
import type { InProcessTool } from './run-agent';

const numRange = z.object({ min: z.number().optional(), max: z.number().optional() });

/** Apollo People Search — free sourcing (see grounding/apollo-toolkit.md for the signal taxonomy). Returns masked names
 *  + has_email + id. Combine WHO (titles/seniority/location) with WHY-NOW signals (funding, hiring,
 *  founded-year, headcount growth, technographic) — stack 2–3, don't over-filter. NEVER reveals email. */
export const apolloPeopleSearchTool = tool(
  'apollo_people_search',
  'Search Apollo for decision-makers by buyer profile (title/seniority/location) AND employer ' +
    'firmographics + "why-now" signal filters. FREE; returns masked last names + a has_email flag + an ' +
    'Apollo id, NEVER the email. Stack 2–3 signals (lead with funding or relevant hiring), don\'t over-filter. ' +
    'To find people AT A SPECIFIC NAMED COMPANY: pass its DOMAIN to organization_domains (e.g. ' +
    "['northwind.example']; find the domain via web if unknown) — do NOT put a company name in q_keywords or the " +
    'hiring filter. (Apollo Organization-id search costs a credit, so it is not available here.)',
  {
    // WHO
    person_titles: z.array(z.string()).optional(),
    person_seniorities: z.array(z.string()).optional(),
    person_not_titles: z.array(z.string()).optional(), // strip recruiters / inbound reps
    person_locations: z.array(z.string()).optional(),
    // WHERE THEY WORK
    organization_num_employees_ranges: z.array(z.string()).optional(),
    organization_keyword_tags: z.array(z.string()).optional(), // vertical keywords, e.g. fintech, saas, marketing agency…
    organization_locations: z.array(z.string()).optional(),
    organization_domains: z.array(z.string()).optional(), // target a NAMED company by its domain (free, precise)
    revenue_range: numRange.optional(),
    // WHY NOW (signals / triggers)
    organization_latest_funding_stages: z.array(z.string()).optional(), // funding-stage codes
    organization_job_titles: z.array(z.string()).optional(), // HIRING filter: roles the company is hiring for — NOT the company name
    organization_num_jobs_range: numRange.optional(),
    organization_founded_year_range: numRange.optional(),
    organization_headcount_growth_past_n_months: z.number().optional(),
    organization_headcount_growth_min_pct: z.number().optional(),
    technology_uids: z.array(z.string()).optional(),
    q_keywords: z.string().optional(), // free-text keywords; fuzzy for company names — prefer organization_domains
    per_page: z.number().max(50).optional(),
  },
  async (args) => {
    // Reject an all-empty query — Apollo returns 50k of irrelevant records and it wastes a call.
    const arrayFilters =
      (args.person_titles?.length ?? 0) +
      (args.person_seniorities?.length ?? 0) +
      (args.person_locations?.length ?? 0) +
      (args.organization_keyword_tags?.length ?? 0) +
      (args.organization_domains?.length ?? 0) +
      (args.organization_num_employees_ranges?.length ?? 0) +
      (args.organization_locations?.length ?? 0) +
      (args.organization_latest_funding_stages?.length ?? 0) +
      (args.organization_job_titles?.length ?? 0) +
      (args.technology_uids?.length ?? 0);
    const hasBound = (r?: { min?: number; max?: number }): boolean => Boolean(r && (r.min != null || r.max != null));
    const hasFilter =
      arrayFilters > 0 ||
      Boolean(args.q_keywords) ||
      hasBound(args.organization_num_jobs_range) ||
      hasBound(args.organization_founded_year_range) ||
      hasBound(args.revenue_range) ||
      Boolean(args.organization_headcount_growth_past_n_months);
    if (!hasFilter) {
      return { content: [{ type: 'text' as const, text: 'Refused: provide at least one filter (titles, keyword_tags, organization_domains, a signal, etc.) — an empty search returns irrelevant records.' }] };
    }
    process.stderr.write(`        apollo: searching people (titles=${(args.person_titles ?? []).join('/') || 'any'})…\n`);
    // Catch a thrown error (e.g. an Apollo timeout that survived the HTTP-layer retry) and return it as a
    // RECOVERABLE tool result instead of letting it escape the handler — a thrown handler error can stall
    // the agent loop (the metered credit tools already do this). The agent can then retry or just submit
    // what it has, so one bad Apollo call cannot wipe out the whole segment.
    let people: Awaited<ReturnType<typeof searchPeople>>;
    try {
      people = await searchPeople({
        personTitles: args.person_titles,
        personSeniorities: args.person_seniorities,
        personNotTitles: args.person_not_titles,
        personLocations: args.person_locations,
        organizationNumEmployeesRanges: args.organization_num_employees_ranges,
        organizationKeywordTags: args.organization_keyword_tags,
        organizationLocations: args.organization_locations,
        organizationDomains: args.organization_domains,
        revenueRange: args.revenue_range,
        organizationLatestFundingStages: args.organization_latest_funding_stages,
        organizationJobTitles: args.organization_job_titles,
        organizationNumJobsRange: args.organization_num_jobs_range,
        organizationFoundedYearRange: args.organization_founded_year_range,
        organizationHeadcountGrowthMonths: args.organization_headcount_growth_past_n_months,
        organizationHeadcountGrowthMinPct: args.organization_headcount_growth_min_pct,
        technologyUids: args.technology_uids,
        qKeywords: args.q_keywords,
        perPage: args.per_page ?? 25,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      process.stderr.write(`        apollo: people search FAILED — ${msg}\n`);
      return txt(
        `Apollo people search failed: ${msg}. This is RECOVERABLE — retry once with the same or a narrower ` +
          'query, move on to a different search, or if you already have viable candidates call submit_result ' +
          'with what you have. Do NOT abandon the run.',
      );
    }
    process.stderr.write(`        apollo: ${people.length} people\n`);
    return { content: [{ type: 'text' as const, text: JSON.stringify({ count: people.length, people }) }] };
  },
);

const txt = (text: string) => ({ content: [{ type: 'text' as const, text }] });

// SECURITY: there is deliberately NO agent-callable Gmail/Drive read tool here.
// A raw `gmail_search_threads` (whole personal-mailbox search) or `drive_read_link` on an agent that ALSO
// holds open-egress WebFetch is a prompt-injection → exfiltration primitive (read private data, then leak
// it in a WebFetch URL). Every pipeline agent ingests untrusted text and needs WebFetch, so these reads
// stay off the agent surface. The one duty that reads Gmail/Drive — the requests-lane `fetch_source` step
// — is code-mediated: orchestrator/requests.ts::runFetchSource reads via integrations/gmail +
// integrations/drive and hands the agent the fetched text as a `source` DATA field. GOOGLE_READ_TOOL_NAMES
// (below) still names these tools so the invariant test can assert no wiring ever grants them.

/**
 * Build the credit-costing Apollo tools bound to THIS run's CreditAccountant. Every handler reserves
 * the credit cost, calls Apollo, then confirms (on success) or releases (on failure). When the per-run
 * or monthly budget is exhausted the tool REFUSES and tells the agent to fall back to free People Search.
 * Tool names deliberately avoid the guardrail's blocked substrings (send/sequence/emailer_campaign/…).
 */
export function makeApolloCreditTools(acct: CreditAccountant): InProcessTool[] {
  // Reserve `cost` → run `call` → confirm the ACTUAL cost (success) / release (failure). `actualCost`
  // (default = nominal) lets an endpoint charge what it really consumed — e.g. email match charges 0 on a
  // no-match — releasing the unused reservation. Otherwise charges the nominal cost (protects the cap).
  const metered = (
    cost: number,
    endpoint: string,
    label: string,
    call: () => Promise<unknown>,
    actualCost?: (result: unknown) => number,
  ) =>
    async () => {
      const chk = await acct.reserve(cost);
      if (!chk.allowed) {
        process.stderr.write(`        apollo: ${label} REFUSED — ${chk.reason}\n`);
        return txt(
          `Refused: ${chk.reason}. Apollo credit budget exhausted — use the FREE apollo_people_search instead. ` +
            `(remaining this run: ${chk.remainingRun}, this month: ${chk.remainingMonth})`,
        );
      }
      process.stderr.write(`        apollo: ${label} (−${cost}cr)…\n`);
      let result: unknown;
      try {
        result = await call();
      } catch (e) {
        acct.release(cost);
        return txt(`Apollo ${endpoint} error: ${e instanceof Error ? e.message : String(e)}`);
      }
      const charged = actualCost ? Math.max(0, Math.min(cost, actualCost(result))) : cost;
      if (charged > 0) await acct.confirm(charged, endpoint);
      if (charged < cost) acct.release(cost - charged);
      return txt(JSON.stringify(result));
    };

  const companySearchTool = tool(
    'apollo_company_search',
    'Resolve a COMPANY NAME → its domain + Apollo org id + firmographics (the name→domain resolver). ' +
      'COSTS 1 credit/request. Pass q_organization_name (e.g. "Northwind Labs"); returns matching ' +
      'orgs with primary domain, employee count, industry. Use this when you have a company name but no domain.',
    {
      q_organization_name: z.string().optional(),
      organization_num_employees_ranges: z.array(z.string()).optional(),
      organization_locations: z.array(z.string()).optional(),
      organization_keyword_tags: z.array(z.string()).optional(),
      per_page: z.number().max(25).optional(),
    },
    async (args) =>
      metered(1, 'mixed_companies/search', `company search (${args.q_organization_name ?? 'filters'})`, () =>
        companySearch({
          qOrganizationName: args.q_organization_name,
          organizationNumEmployeesRanges: args.organization_num_employees_ranges,
          organizationLocations: args.organization_locations,
          organizationKeywordTags: args.organization_keyword_tags,
          perPage: args.per_page,
        }),
      )(),
  );

  const orgEnrichTool = tool(
    'apollo_org_enrich',
    'Full firmographics for ONE company by DOMAIN (revenue, headcount, tech, funding). COSTS 1 credit.',
    { domain: z.string() },
    async (args) => metered(1, 'organizations/enrich', `org enrich (${args.domain})`, () => orgEnrich(args.domain))(),
  );

  const orgEnrichBulkTool = tool(
    'apollo_org_enrich_bulk',
    'Full firmographics for 1–10 companies by DOMAIN. COSTS 1 credit PER domain.',
    { domains: z.array(z.string()).min(1).max(10) },
    async (args) =>
      metered(args.domains.length, 'organizations/bulk_enrich', `org enrich bulk (${args.domains.length})`, () =>
        bulkOrgEnrich(args.domains),
      )(),
  );

  const orgInfoTool = tool(
    'apollo_org_info',
    'Complete organization record by Apollo ORG ID (from apollo_company_search). COSTS 1 credit.',
    { organization_id: z.string() },
    async (args) =>
      metered(1, 'organizations/{id}', `org info (${args.organization_id})`, () => completeOrgInfo(args.organization_id))(),
  );

  const orgJobsTool = tool(
    'apollo_org_jobs',
    'Open job postings for an org by Apollo ORG ID — concrete hiring signal. COSTS 1 credit.',
    { organization_id: z.string() },
    async (args) =>
      metered(1, 'organizations/{id}/job_postings', `org jobs (${args.organization_id})`, () =>
        orgJobPostings(args.organization_id),
      )(),
  );

  const newsTool = tool(
    'apollo_news_search',
    'Recent news articles for "why-now" signals (by keywords and/or org ids). COSTS 1 credit/request.',
    { q_keywords: z.string().optional(), organization_ids: z.array(z.string()).optional(), per_page: z.number().max(25).optional() },
    async (args) =>
      metered(1, 'news_articles/search', 'news search', () =>
        newsSearch({ qKeywords: args.q_keywords, organizationIds: args.organization_ids, perPage: args.per_page }),
      )(),
  );

  const personDetailsTool = tool(
    'apollo_person_details',
    'Full person record by Apollo PERSON ID (from apollo_people_search). COSTS 1 credit.',
    { person_id: z.string() },
    async (args) => metered(1, 'people/{id}', `person details (${args.person_id})`, () => personDetails(args.person_id))(),
  );

  const emailMatchTool = tool(
    'apollo_email_match',
    'Reveal ONE contact\'s work email by Apollo CONTACT ID (People Match). COSTS 1 credit (0 if no match). ' +
      'This is data acquisition, not sending — nothing is ever sent. Use only when you actually need the email.',
    { apollo_contact_id: z.string() },
    async (args) =>
      metered(
        1,
        'people/match',
        `email match (${args.apollo_contact_id})`,
        () => enrichEmail(args.apollo_contact_id),
        (r) => ((r as { email?: string | null })?.email ? 1 : 0), // Apollo charges 0 on no-match
      )(),
  );

  return [
    companySearchTool,
    orgEnrichTool,
    orgEnrichBulkTool,
    orgInfoTool,
    orgJobsTool,
    newsTool,
    personDetailsTool,
    emailMatchTool,
  ];
}

/** Names of the raw Google-workspace read tools (whole-mailbox search + Drive read). These tools are NOT
 *  built or wired to any agent (see the SECURITY note above); the names live on so the invariant test in
 *  tool-allowlist.test.ts and the registry surface map can pin exactly which tool names may never be
 *  granted alongside open-egress WebFetch/WebSearch. */
export const GOOGLE_READ_TOOL_NAMES = ['gmail_search_threads', 'drive_read_link'] as const;

/** Names of the credit-costing Apollo tools (for the allowlist). Free People Search is separate. */
export const APOLLO_CREDIT_TOOL_NAMES = [
  'apollo_company_search',
  'apollo_org_enrich',
  'apollo_org_enrich_bulk',
  'apollo_org_info',
  'apollo_org_jobs',
  'apollo_news_search',
  'apollo_person_details',
  'apollo_email_match',
] as const;
