// Nightly step: Source.
//
// One SDR agent per segment in the profile's sourcing.json runs concurrently, each with its own brief,
// industries and target count; their pools are then merged. Segments fail independently: one empty or
// timed-out pool never aborts the others, and a timed-out SDR still returns its last submitted partial
// pool (see run-agent.ts). Every trigger and insight must carry a verifying URL, so the drafter only
// ever cites sourced facts.

import { readFileSync } from 'node:fs';
import type { Config } from '../config';
import type { RunContext, IntakeResult, CandidatePool, CandidateAccount, CandidateContact } from './types';
import { runAgent } from '../agents/run-agent';
import { wiringFor } from '../agents/tool-allowlist';
import { CandidatePoolSchema } from '../agents/schemas';
import { APOLLO_TOOLKIT_PATH } from '../grounding/registry';
import { readProfileDoc, type Segment } from '../profile/index';
import { learningsViewFor } from './learnings-view';
import { errMsg } from './util';
import { HOOK_CATALOG } from '../agents/hook-catalog';

/**
 * The hard-exclusion text for a segment with a size floor, or null when it has none. Callers inject
 * nothing at all in the null case, so a profile without floors produces the same input as before.
 */
export function sizeFloorBrief(segment: Segment): { hardExclusions: string; focusAddendum: string } | null {
  const floor = segment.sizeFloor;
  if (!floor || floor.minEmployees <= 0) return null;
  const n = floor.minEmployees;
  const scope =
    floor.verticalKeywords && floor.verticalKeywords.length > 0
      ? `companies whose vertical is ${floor.verticalKeywords.join(' / ')}`
      : 'companies in this segment';
  const except =
    floor.exceptVerticalKeywords && floor.exceptVerticalKeywords.length > 0
      ? ` Companies whose vertical is ${floor.exceptVerticalKeywords.join(' / ')} are not affected.`
      : '';
  return {
    hardExclusions:
      `Exclude ${scope} with FEWER than ${n} employees. ${floor.reason}${except} Use ` +
      'organization_num_employees_ranges at query time to filter by size before you spend a person-search ' +
      'call. A candidate with UNKNOWN headcount that looks small by inspection is also out.',
    focusAddendum: ` HARD EXCLUSION: ${scope} under ${n} employees are out of scope (see \`hardExclusions\`).`,
  };
}

/** Distinct company names from recent run memory, so SDRs avoid re-sourcing accounts just worked. */
function recentCompanies(intake: IntakeResult): string[] {
  return [
    ...new Set(
      intake.recentMemory
        .flatMap((m) => m.accountsTouched)
        .map((a) => (a as { company?: unknown }).company)
        .filter((c): c is string => typeof c === 'string' && c.length > 0),
    ),
  ].slice(0, 60);
}

export async function source(ctx: RunContext, intake: IntakeResult): Promise<CandidatePool> {
  const recentlyTouchedCompanies = recentCompanies(intake);

  // The Apollo toolkit and the profile docs are context, not hard dependencies: a missing file degrades
  // the guidance and is logged instead of crashing the phase.
  const readOrLog = (label: string, read: () => string): string => {
    try {
      return read();
    } catch (e) {
      ctx.runLog.push({ phase: 'source', message: `${label} not loaded: ${errMsg(e)}`, atIso: new Date().toISOString() });
      return '';
    }
  };
  const docs: SourcingDocs = {
    apolloToolkit: readOrLog('Apollo toolkit', () => readFileSync(APOLLO_TOOLKIT_PATH, 'utf8')),
    companyDoc: readOrLog('company.md', () => readProfileDoc('company')),
    audiencesDoc: readOrLog('audiences.md', () => readProfileDoc('audiences')),
  };

  const segments = ctx.config.sourcing.segments;
  const pools = await Promise.all(segments.map((s) => sourceSegment(ctx, intake, s, recentlyTouchedCompanies, docs)));
  return mergePools(pools, segments, ctx.config);
}

interface SourcingDocs {
  apolloToolkit: string;
  companyDoc: string;
  audiencesDoc: string;
}

async function sourceSegment(
  ctx: RunContext,
  intake: IntakeResult,
  segment: Segment,
  recentlyTouchedCompanies: string[],
  docs: SourcingDocs,
): Promise<CandidatePool> {
  const w = wiringFor('sdr', ctx.creditAccountant);
  const floor = sizeFloorBrief(segment);
  const includeAudiencesDoc = segment.useAudiencesDoc && docs.audiencesDoc !== '';
  const input = JSON.stringify({
    role: segment.label,
    task:
      `You are ${segment.label}. ${segment.focus}${floor?.focusAddendum ?? ''}\n\n` +
      'Source in-market ACCOUNTS from concrete trigger events and the right decision-maker CONTACTS for each. ' +
      'Apollo gives you STRUCTURED contacts directly — build your pool primarily from apollo_people_search ' +
      '(free — masked last name + has_email + apollo id, never the email; up to 10 per call). Use a FEW ' +
      'WebSearch calls to choose which companies/triggers to pursue AND to VERIFY each trigger.\n\n' +
      'WHAT WE SELL: `companyDoc` describes the seller and its offer. Source only accounts it plausibly fits.\n\n' +
      'APOLLO FILTERS: `apolloFilters` holds the starting People Search filters from the profile (titles, ' +
      'seniorities, locations, employee ranges, keyword tags, titles to exclude). Start from them and narrow ' +
      'with signals; never source an excluded title or domain.\n\n' +
      'APOLLO TOOLKIT (your mechanics skill — the `apolloToolkit` field): it lists the FREE People Search ' +
      'signal filters and maps each trigger type to its parameter — funding stage, hiring/job titles, headcount ' +
      'growth, founded-year, technographic, locations. Stack 2–3 signals (lead with funding or relevant hiring), ' +
      'narrow with signals instead of paging to the ceiling. PAID APOLLO is available within a credit budget: ' +
      'prefer FREE People Search first, then use the paid tools when they add real value — apollo_company_search ' +
      '(resolve a company name→domain), apollo_org_enrich / apollo_org_jobs / apollo_news_search for firmographics ' +
      '+ why-now. The tools refuse once the budget is exhausted (fall back to free search); spend deliberately.\n\n' +
      'SOURCING (best-effort — do NOT over-spend time): when you find a verifying URL for a trigger, put it in ' +
      'triggerSourceUrl (account + contact) and add {label, url} to the contact\'s `sources` — that gives the ' +
      'Drafter a head start and shows on the ticket. But your PRIORITY is concrete, real triggers + VOLUME, ' +
      'not exhaustive URL-hunting: the Drafter independently verifies and cites every specific fact at draft ' +
      'time. Keep each trigger truthful and concrete (a real general trigger beats an invented specific). ' +
      'FRESHNESS & CURRENCY: only pursue triggers still CURRENT as of today (see the system-prompt date). ' +
      'Verify TWO things, not one: (1) a dated EVENT has not already fully played out (conference ended, ' +
      'deal closed, exec departed, product shipped); AND (2) for any STANDING relationship you cite ' +
      '(partnership, deal, campaign, role), establish its MOST RECENT development and its FORWARD status — do ' +
      'NOT pass a years-old or lapsed relationship as a current "active" trigger (a relationship that merely ' +
      'EXISTS is not a why-now). Note its latest development + status in the triggerSignal so downstream can ' +
      'judge currency. A stale, lapsed, or wrong-tense trigger wastes a downstream slot, so a fresh ' +
      'general-but-REAL trigger beats a stale specific. Do NOT burn your whole time budget searching — the ' +
      'moment you hit your target, submit.\n\n' +
      '⏱ STRICT BUDGET — you WILL be killed at a hard timeout, so PROTECT YOUR WORK by submitting ' +
      'PROGRESSIVELY: call submit_result EARLY with an initial batch (the moment you have ~10 viable, SOURCED ' +
      'candidates), then KEEP sourcing toward your target and call submit_result AGAIN with the FULL CUMULATIVE ' +
      'pool each time (every candidate so far, not just the new ones — each submission REPLACES the previous). ' +
      'That way a timeout salvages your best-so-far pool instead of losing the whole segment. The moment you ' +
      'reach your target, submit the final cumulative pool and stop. A solid partial pool always beats nothing.\n\n' +
      'Map each contact to its account; every contact carries apolloContactId + hasEmail + companyName + a ' +
      'concrete, SOURCED triggerSignal — plus, when you can: `whyNow` (one line tying the trigger to timing), ' +
      '`triggerConfidence` (high/medium/low per source quality — be honest, a low is useful), and ' +
      '`suggestedHookId` (the EXACT id from `hookCatalog` of your suggested angle; advisory — the AE confirms ' +
      'or overrides). Email reveal (apollo_email_match) costs a credit and is rarely needed at sourcing — leave it ' +
      'for the downstream draft/approval step unless a specific ask requires it.\n\n' +
      'APOLLO PLAYBOOK (the team\'s verified API expertise — the `apolloPlaybook` field): per-endpoint params ' +
      'that work, costs, and gotchas learned from calibration. Trust it over the toolkit doc where they differ.\n\n' +
      'KEY INSIGHTS — aggregate genuinely NEW/notable discoveries into `keyInsights`, grouped into a few themed ' +
      'BUCKETS (e.g. "Funding & Launches", "Competitor Moves", "Hiring Signals", "Event Timing"). Attach the ' +
      "1–3 lead-specific insights to that contact's `insights`, and put their verifying URLs in `sources`." +
      (includeAudiencesDoc
        ? '\n\nAUDIENCES (the `audiencesDoc` field): the ideal-customer segments with their pains and triggers. ' +
          'Match each candidate to the closest audience and use it to sharpen `icpFitRationale` (the real pain ' +
          'point and why our offer solves it) and `suggestedHookId`. A figure from it is citable ONLY for a ' +
          'candidate in that SAME audience; with no matching audience, reason by analogy and never cite its numbers.'
        : ''),
    focusIndustries: segment.industries,
    targetCandidateCount: segment.targetCount,
    apolloFilters: ctx.config.sourcing.apollo,
    companyDoc: docs.companyDoc,
    apolloToolkit: docs.apolloToolkit,
    hookCatalog: HOOK_CATALOG,
    ...(includeAudiencesDoc ? { audiencesDoc: docs.audiencesDoc } : {}),
    signalReport: intake.signalReport,
    recentlyTouchedCompanies,
    // The SDR's scoped slice of the learnings (identity when scoped learnings are off). No channel
    // filter: sourcing happens before channels are assigned.
    learnings: learningsViewFor('sdr', ctx.learnings?.content ?? null, { enabled: ctx.config.scopedLearningsEnabled }),
    apolloPlaybook: ctx.apolloPlaybook?.content ?? null,
    // Present only when the segment has a size floor; JSON.stringify drops an undefined value.
    hardExclusions: floor?.hardExclusions,
  });

  try {
    return await runAgent({
      agent: 'sdr',
      input,
      resultSchema: CandidatePoolSchema,
      nowIso: ctx.nowIso,
      tools: w.tools,
      allowedToolNames: w.allowedToolNames,
      disallowedToolNames: w.disallowedToolNames,
      maxTurns: 40,
      onUsage: ctx.tokens.sink('source', 'sdr'),
    });
  } catch (e) {
    ctx.runLog.push({ phase: 'source', message: `${segment.label} failed: ${errMsg(e)}`, atIso: new Date().toISOString() });
    return { accounts: [], contacts: [], keyInsights: [] };
  }
}

/** Lower-cased bare domain of a URL or hostname, or '' when there is none. */
function bareDomain(raw: string | undefined): string {
  if (!raw) return '';
  const host = raw.trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/?#]/)[0] ?? '';
  return host.replace(/^www\./, '');
}

/**
 * Merge segment pools. Account `ref` is a local key each SDR mints on its own, so it is namespaced per
 * segment to keep two segments' refs from cross-wiring contacts to the wrong account. Contacts dedupe
 * globally by apolloContactId. Accounts on the profile's excludeDomains list are dropped with their contacts.
 * Key-insight buckets with the same name are joined into one.
 */
export function mergePools(pools: CandidatePool[], segments: Segment[], config?: Pick<Config, 'sourcing'>): CandidatePool {
  const excluded = new Set((config?.sourcing.apollo.excludeDomains ?? []).map((d) => bareDomain(d)).filter(Boolean));
  const accounts: CandidateAccount[] = [];
  const contacts: CandidateContact[] = [];
  const keyInsights: CandidatePool['keyInsights'] = [];
  const seenContact = new Set<string>();

  pools.forEach((pool, i) => {
    const ns = (ref: string): string => `b${i}:${ref}`;
    const segmentKey = segments[i]?.key ?? `b${i}`;
    const droppedRefs = new Set<string>();
    for (const a of pool.accounts) {
      if (excluded.has(bareDomain(a.domain))) {
        droppedRefs.add(a.ref);
        continue;
      }
      accounts.push({ ...a, ref: ns(a.ref) });
    }
    for (const c of pool.contacts) {
      if (droppedRefs.has(c.accountRef)) continue;
      if (seenContact.has(c.apolloContactId)) continue;
      seenContact.add(c.apolloContactId);
      contacts.push({ ...c, accountRef: ns(c.accountRef), segmentKey });
    }
    for (const b of pool.keyInsights) {
      // SDRs name their buckets independently; join same-named buckets (case and spacing ignored) so the
      // brief shows one heading per theme, and drop an item another segment already reported.
      const key = b.bucket.trim().toLowerCase().replace(/\s+/g, ' ');
      const existing = keyInsights.find((k) => k.bucket.trim().toLowerCase().replace(/\s+/g, ' ') === key);
      if (!existing) {
        keyInsights.push({ bucket: b.bucket, items: [...new Set(b.items)] });
        continue;
      }
      for (const item of b.items) if (!existing.items.includes(item)) existing.items.push(item);
    }
  });

  return { accounts, contacts, keyInsights };
}
