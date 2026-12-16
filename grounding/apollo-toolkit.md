# Apollo API toolkit for sourcing
### Injected into every SDR run alongside `prompts/sdr.md`

This file is the **mechanics layer** beneath the sourcing strategy. The SDR prompt and the profile
(`sourcing.json`, `company.md`, `audiences.md`) tell you *who* to find and *why* they fit; this file
tells you the **Apollo API calls** that find them: what each returns, what it costs, and the rules
around each. It does not replace the SDR prompt.

Endpoints are given as REST paths, with the engine's tool name in parentheses.

---

## The rule that shapes everything: paid access, bounded by a budget

> You may use **any** useful Apollo endpoint, bounded by a credit budget rather than a free-only gate.
> A run budget (default **200 credits per run**) and a rolling **monthly cap** (default **2,500**)
> meter every credit-costing call. Once the budget is spent the paid tools refuse, and you fall back to
> free People Search. **Spend deliberately.**
>
> **The calibration playbook is the live source of truth for Apollo mechanics** (the `apolloPlaybook`
> field in your input): per-endpoint parameters, costs and gotchas verified in practice. Trust it over
> this static primer where they differ.

Apollo calls are either **free** or **credit-costing**:

- **Free.** People Search and its firmographic and activity filters. This is your workhorse for
  sourcing and qualifying: reach for it first. Results carry a *masked* last name and a `has_email`
  flag, which is enough to source and qualify.
- **Credits (budgeted).** Company Search (name to domain), Organization Enrich, Organization Job
  Postings, News Search, Person Details and People Match (email reveal). Each costs about one credit
  per result. Use them when they add real value, such as resolving a company name to its domain,
  confirming a funding or hiring signal, or finding a sharper hook.

**Email reveal stays disciplined.** People Match reveals a contact's email for about one credit.
Revealing an email is data acquisition, not sending: the engine has no send path, and nothing is ever
sent on its own in any phase. Sourcing rarely needs a reveal; the PM's gated enrichment path reveals
emails for approved leads. Reveal one yourself only when a task requires it, and check dedupe and
suppression first. Never spend a credit on someone already in the pipeline.

---

## The toolkit

### 1. People Search: primary sourcing  **[core]**
- **Endpoint:** `POST /api/v1/mixed_people/api_search`  (`apollo_people_search`)
- **Cost:** free. Requires a **master API key**.
- **Returns (per person):** Apollo `id`, `first_name`, **masked `last_name`** (for example `Ba***e`),
  `title`, organization name and firmographics, location, `has_email`, `has_direct_phone`. **No email
  or phone.**
- **Use it for:** every sourcing pass. Combine who-filters (title, seniority, location) with the signal
  filters below (why now) to surface in-market prospects.
- **Watch:** results are capped at 50,000 records (100 per page, up to 500 pages). Narrow with signals
  instead of paging.
- **Into the candidate record:** the Apollo `id`, the `has_email` flag (so the engine knows a reveal is
  possible without spending), title, company and the signals that matched.

### 2. Organization Job Postings: hiring signal  **[credits]**
- **Endpoint:** `GET /api/v1/organizations/{organization_id}/job_postings`  (`apollo_org_jobs`)
- **Cost:** about one credit per request. Call it on *shortlisted* accounts only.
- **Returns:** the account's open roles: title, function, location, posted date, link.
- **Use it for:** two things. Active hiring in the function your profile sells to is a strong
  in-market signal, so weight it under Signal Strength. And a specific open role gives the drafter a
  true, checkable hook ("saw you're hiring a marketing operations lead").
- **Pair it with the search-time hiring filter:** filter the *search* for companies that are hiring
  (free, broad), then call this endpoint on the few you shortlist.

### 3. Organization Enrichment: account context  **[credits, sparingly]**
- **Endpoint:** `POST /api/v1/organizations/enrich` by domain  (`apollo_org_enrich`; bulk:
  `apollo_org_enrich_bulk`, up to 10 domains, one credit each)
- **Cost:** about one credit per request. Shortlisted accounts only.
- **Returns:** firmographics by domain: industry, size, revenue, funding history, technologies,
  description.
- **Use it for:** filling in detail search didn't return, such as funding recency or tech stack, for
  qualification and a sharper hook. Not part of the broad sweep.

### 4. People Match: reveal contact email  **[credits]**
- **Endpoint:** `POST /api/v1/people/match`  (`apollo_email_match`)
- **Cost:** about one credit per matched contact (none on no match). Phone costs more: **never reveal
  a phone number.**
- **Returns:** full name and verified email.
- **Discipline:**
  - Sourcing and qualifying rarely need it. The PM's gated enrichment path reveals emails for
    **approved** leads.
  - If a task needs an email, confirm the contact passed **dedupe and suppression** first.
  - Bulk match is not exposed: its id semantics differ from single match, so loop
    `apollo_email_match` instead.

### 5. Company Search: name to domain  **[credits]**
- **Endpoint:** `POST /api/v1/mixed_companies/search`  (`apollo_company_search`)
- **Cost:** about one credit per request. It is **not** free.
- **Use it for:** resolving a **company name to its domain, Apollo org id and firmographics** when you
  have a name but no domain. Then pass the domain to free People Search (`organization_domains`) to find
  people there, or to `apollo_org_enrich` / `apollo_org_jobs` for context.
- People Search already carries every org-level filter and returns the person, so for broad sourcing
  stay in People Search. Use Company Search for the name-to-domain lookup.

### 6. News Search: why now  **[credits]**
- **Endpoint:** `POST /api/v1/news_articles/search`  (`apollo_news_search`), about one credit per
  request.
- Recent news by keyword or org id: a sharp why-now hook when web search is thin.

---

## Signal filter taxonomy

These are **People Search parameters**: free, and what turn a name list into an in-market list. Map
them to the triggers in `audiences.md`. Check exact parameter names and enum values against Apollo's
People Search reference (`docs.apollo.io/reference/people-api-search`).

**Who (demographic):**
- `person_titles`, `person_seniorities`, `person_locations`: the buyer profile from `sourcing.json`.
  Use `person_not_titles` to strip noise (recruiters, reps pitching *you*).

**Where they work (firmographic):**
- `q_organization_keyword_tags`: vertical (for example `saas`, `fintech`, `payments`).
- `organization_num_employees_ranges`: size band.
- `organization_locations`: HQ geography.
- `revenue_range`: a budget proxy.

**Why now (the triggers):**
- **Funding:** `organization_latest_funding_stage_cd` (plus a funding-date range where available).
  Just raised means budget and a growth mandate.
- **Hiring:** `q_organization_job_titles` with `organization_num_jobs_range`. A company hiring into the
  function you sell to is building the team that buys. Use Job Postings on shortlisted accounts for
  specifics.
- **Headcount growth:** `organization_headcount_growth_range` with
  `organization_headcount_growth_past_n_months`. Fast scaling means growing budgets and new projects.
- **Technographic:** `currently_using_any_of_technology_uids`. The prospect uses a tool that signals
  fit (for example the CRM or ad platforms your product connects to).
- **Recency:** `organization_founded_year_range`. Newer companies building from scratch.

**Stack two or three signals, not all of them.** Over-filtering empties the results. Lead with the
strongest trigger for the segment, then add one firmographic narrowing.

---

## What is not in the toolkit

- **Sequences and emailer campaigns.** Automatic sending breaks the engine's no-send rule: the engine
  stages drafts and a person sends them from their own inbox.
- **Buying-intent topic filters.** Not exposed in the People Search API (UI only). If the operator
  wants intent data, they pick high-intent accounts in the Apollo UI and feed them in through a Linear
  intake ticket; it is never an automated filter.
- **Tasks, the Contacts CRM and Analytics.** Redundant with Linear and Supabase, or irrelevant here.

---

## Apollo guardrails (on top of the global guardrails)

1. **Free People Search first; paid endpoints within budget.** Stop when the tools say the budget is
   spent.
2. **Only verified facts.** Assert only what a call returned. A masked last name means you don't have
   the last name. A signal you didn't filter on is a signal you can't claim. Every hook traces to real
   Apollo data, such as a real funding stage or a real open role.
3. **Dedupe and suppression before an email reveal.**
4. **Respect the budget; never raise your own.** The operator sets it.
5. **Rate limits.** Keep concurrency low and narrow with signals instead of paging to the ceiling.
