// Phase 3 — Qualify (AE).
//
// Scores candidates 0–100 against the profile's rubric, tiers them A/B/C/D, and assigns a channel and a
// hook. Runs once per sourcing segment: each AE call scores only that segment's candidates, so the pool
// per call stays bounded (one call over the whole merged pool times out at high effort) and the
// per-segment quota falls out naturally — keep the top N of each segment, none crowding another.
// The AE may verify a shaky fact with Apollo or the web, but defaults to scoring directly; email
// enrichment is credit-gated and belongs to the PM.

import type { Config } from '../config';
import type { RunContext, CandidatePool, CandidateAccount, CandidateContact, QualifiedLead, Tier } from './types';
import { runAgent } from '../agents/run-agent';
import { wiringFor } from '../agents/tool-allowlist';
import { QualifyResultSchema } from '../agents/schemas';
import { HOOK_CATALOG, canonicalizeHookId } from '../agents/hook-catalog';
import { readProfileDoc, sizeFloorApplies } from '../profile/index';
import { learningsViewFor } from './learnings-view';
import { gap, errMsg } from './util';

export async function qualify(ctx: RunContext, pool: CandidatePool): Promise<QualifiedLead[]> {
  // Split candidates by sourcing segment (stamped at merge in source.ts; 'unknown' defensively).
  const bySegment = new Map<string, CandidateContact[]>();
  for (const c of pool.contacts) {
    const k = c.segmentKey ?? 'unknown';
    const arr = bySegment.get(k);
    if (arr) arr.push(c);
    else bySegment.set(k, [c]);
  }
  const perSegment = ctx.config.perSegmentQualifiedTarget;

  // Score each segment concurrently on its own bounded sub-pool, then keep its top N by score.
  const perSegmentKept = await Promise.all(
    [...bySegment.entries()].map(async ([segmentKey, contacts]) => {
      const subPool: CandidatePool = {
        accounts: pool.accounts.filter((a) => contacts.some((c) => c.accountRef === a.ref)),
        contacts,
        keyInsights: [],
      };
      let leads: QualifiedLead[] = [];
      try {
        leads = await qualifySegment(ctx, subPool, { segmentKey });
      } catch (e) {
        ctx.runLog.push(gap('qualify', `segment '${segmentKey}' scoring failed: ${errMsg(e)}`));
        return [];
      }
      // Code-enforced threshold (the pursue gate is authoritative, not the agent's word), then top-N.
      const kept = leads
        .filter((l) => l.disposition === 'pursue' && l.score >= ctx.config.minScoreToPursue)
        .sort((a, b) => b.score - a.score)
        .slice(0, perSegment);
      if (kept.length < perSegment) {
        ctx.runLog.push(gap('qualify', `segment '${segmentKey}' under quota: ${kept.length}/${perSegment} qualified (narrow pool or low scores)`));
      }
      return kept;
    }),
  );

  // Merge; the daily ceiling is a final safety bound (highest score first across segments). It defaults to
  // segments × perSegment, so one high-scoring segment can never crowd out another's allocation.
  return perSegmentKept.flat().sort((a, b) => b.score - a.score).slice(0, ctx.config.dailyQualifiedTarget.max);
}

/** Clamp the AE's per-lead touchPlan at the produce boundary, so a plan can be neither spammy nor useless:
 *  cadenceDays ∈ [4,14], maxTouches ∈ [2,4], reEngageMonths ∈ [1,3]. Absent ⇒ undefined (the engine default
 *  applies downstream). A non-finite cadence/touch number defaults to the engine baseline (6/3); a non-finite or
 *  absent reEngageMonths stays undefined (the exhaustion sweep then falls back to the tier-driven default).
 *  Out-of-range is clamped + logged. */
export function clampTouchPlan(tp: QualifiedLead['touchPlan'], log: (m: string) => void): QualifiedLead['touchPlan'] {
  if (!tp) return undefined;
  const cadenceDays = Number.isFinite(tp.cadenceDays) ? Math.min(14, Math.max(4, Math.round(tp.cadenceDays))) : 6;
  const maxTouches = Number.isFinite(tp.maxTouches) ? Math.min(4, Math.max(2, Math.round(tp.maxTouches))) : 3;
  // reEngageMonths is OPTIONAL — when absent/non-finite leave it undefined so the sweep applies the tier default
  // (never coerce a missing window to a number here). Present ⇒ clamp to the 1–3 month window.
  const reEngageMonths = tp.reEngageMonths != null && Number.isFinite(tp.reEngageMonths) ? Math.min(3, Math.max(1, Math.round(tp.reEngageMonths))) : undefined;
  if (cadenceDays !== tp.cadenceDays || maxTouches !== tp.maxTouches) {
    log(`touchPlan clamped: cadence ${tp.cadenceDays}→${cadenceDays}d, touches ${tp.maxTouches}→${maxTouches}`);
  }
  if (reEngageMonths !== undefined && reEngageMonths !== tp.reEngageMonths) {
    log(`touchPlan clamped: reEngageMonths ${tp.reEngageMonths}→${reEngageMonths}mo`);
  }
  return { cadenceDays, maxTouches, touchAngles: tp.touchAngles, cadenceRationale: tp.cadenceRationale, reEngageMonths, reEngageRationale: tp.reEngageRationale };
}

const TIER_RANK: Record<Tier, number> = { A: 4, B: 3, C: 2, D: 1 };

/**
 * Post-AE clamp for the profile's size floors: an account with a KNOWN `employeeCount` below its
 * segment's floor is capped at tier C with disposition nurture, whatever the AE scored. An unknown
 * headcount is left to the AE (the prompt asks it to apply the same rule by inspection); code only acts
 * on a known number. A floor scoped by vertical keywords applies only to matching accounts.
 *
 * The tier is capped, never raised: A and B drop to C, C and D stay put. The rationale gets a
 * " [deprioritized segment]" suffix so the board and the learnings loop can see why.
 *
 * `segmentKeyOverride`: callers should pass the segment key resolved from their own input pool. The AE's
 * echoed contact has no `segmentKey` (the result schema strips unknown keys), so `lead.contact.segmentKey`
 * is only a fallback for hand-built test fixtures.
 */
export function clampDeprioritizedSegment(
  lead: QualifiedLead,
  account: CandidateAccount | undefined,
  config: Pick<Config, 'sourcing'>,
  log: (m: string) => void,
  segmentKeyOverride?: string,
): QualifiedLead {
  const employeeCount = account?.employeeCount;
  if (employeeCount == null) return lead;

  const segmentKey = segmentKeyOverride ?? lead.contact.segmentKey;
  const segment = config.sourcing.segments.find((s) => s.key === segmentKey);
  if (!sizeFloorApplies(segment?.sizeFloor, employeeCount, account?.vertical)) return lead;

  const tier: Tier = TIER_RANK[lead.tier] > TIER_RANK.C ? 'C' : lead.tier;
  log(
    `deprioritized segment: ${lead.contact.companyName} (${employeeCount} employees < ${segment!.sizeFloor!.minEmployees}, ` +
      `${segment!.key} floor) tier ${lead.tier}→${tier}, disposition→nurture`,
  );
  // The AE is told to end the rationale with the same tag, so add it only when it is not already there.
  const tag = '[deprioritized segment]';
  const rationale = lead.rationale.trimEnd().endsWith(tag) ? lead.rationale : `${lead.rationale} ${tag}`;
  return { ...lead, tier, disposition: 'nurture', rationale };
}

/** The size floors the AE is told about, or undefined when no segment in this pool has one. */
function floorsFor(config: Pick<Config, 'sourcing'>, segmentKey: string | undefined): Array<Record<string, unknown>> | undefined {
  const segments = segmentKey ? config.sourcing.segments.filter((s) => s.key === segmentKey) : config.sourcing.segments;
  const floors = segments
    .filter((s) => s.sizeFloor && s.sizeFloor.minEmployees > 0)
    .map((s) => ({
      segment: s.key,
      minEmployees: s.sizeFloor!.minEmployees,
      ...(s.sizeFloor!.verticalKeywords ? { appliesToVerticals: s.sizeFloor!.verticalKeywords } : {}),
      ...(s.sizeFloor!.exceptVerticalKeywords ? { exceptVerticals: s.sizeFloor!.exceptVerticalKeywords } : {}),
      reason: s.sizeFloor!.reason,
    }));
  return floors.length > 0 ? floors : undefined;
}

/**
 * One AE call over a single segment's bounded candidate sub-pool. Returns every scored lead; `qualify`
 * applies the pursue threshold and quota. `opts.directive` prepends a mode instruction (re-qualification
 * uses it to say the shown trigger is stale). `opts.segmentKey` names the segment the sub-pool came from;
 * when it is unknown (recycle, re-engage) every segment's floors and the audiences doc are included.
 * Exported for re-engage.
 */
export async function qualifySegment(ctx: RunContext, pool: CandidatePool, opts?: { directive?: string; segmentKey?: string }): Promise<QualifiedLead[]> {
  const w = wiringFor('ae', ctx.creditAccountant);
  const segment = ctx.config.sourcing.segments.find((s) => s.key === opts?.segmentKey);
  // Context, not a hard dependency: a missing file is logged and scoring continues without it.
  const readOrGap = (label: string, read: () => string): string => {
    try {
      return read();
    } catch (e) {
      ctx.runLog.push(gap('qualify', `${label} not loaded: ${errMsg(e)}`));
      return '';
    }
  };
  const companyDoc = readOrGap('company.md', () => readProfileDoc('company'));
  const includeAudiencesDoc = segment ? segment.useAudiencesDoc : true;
  const audiencesDoc = includeAudiencesDoc ? readOrGap('audiences.md', () => readProfileDoc('audiences')) : '';
  // Undefined when no floor applies, so JSON.stringify drops the key entirely.
  const deprioritization = floorsFor(ctx.config, opts?.segmentKey);
  const input = JSON.stringify({
    task:
      (opts?.directive ? opts.directive + ' ' : '') +
      'Score every candidate 0–100 against the rubric (show the per-dimension breakdown), assign a tier, ' +
      'decide pursue/nurture/discard, and assign a channel + opening hook id. Only assign email to A-tier. ' +
      '`rubric` gives each dimension\'s weight and what earns points on it for this seller; score each ' +
      'dimension out of its weight. ' +
      'Set assignedHookId to the EXACT id from `hookCatalog` (below) that best fits the angle — do NOT invent ' +
      'a new id or re-slugify a label. Candidates may carry the SDR\'s `whyNow` / `triggerConfidence` / ' +
      '`suggestedHookId`: weight Timing by whyNow, discount Signal Strength on a low triggerConfidence, and ' +
      'treat suggestedHookId as the SDR\'s advisory read — confirm or override it with your own judgment. ' +
      'FRESHNESS GATE: judge every trigger against today (see the system-prompt date) — down-score Timing/' +
      'Signal Strength for, or push to nurture/discard, any trigger you can SEE is stale or that the data ' +
      'shows has already fully played out (event ended, deal closed, exec departed, product already shipped). ' +
      'Do NOT penalize a plausibly-current trigger merely because you did not independently verify it — ' +
      'absence of confirmation is not evidence of staleness. When triggers are otherwise comparable, prefer ' +
      'the fresher one. ' +
      'ONGOING-RELATIONSHIP TEST: a standing relationship (partnership, sponsorship, deal, naming rights, ' +
      'ambassadorship, exec role) is NOT a current why-now just because it exists — a true fact is ' +
      'not automatically a current signal. Score Timing and Signal Strength on its FORWARD status as of ' +
      'today, NOT its start date. Give it NO why-now credit — score Timing and Signal Strength as if that ' +
      'trigger were ABSENT (so the lead can only reach A-tier on a SEPARATE, genuinely fresh signal) — ONLY ' +
      'when you can SEE it is stale: it is expiring / in its final term / lapsed / unrenewed / absent from ' +
      "the partner's current channels, OR its latest confirmable development is older than the recency bar " +
      'for its TYPE, OR a currency check you run comes back negative. Per-TYPE bar: fast-moving signals (a ' +
      'sponsorship, activation, campaign, launch tie-in, new hire/role) need a confirmable development within ' +
      '~6 months or a clearly active current window; long-horizon commitments (multi-year contracts) stay ' +
      'relevant across their term and KEEP credit while plausibly mid-term (not in their final months, not ' +
      'reported lapsed/non-renewed) even without a fresh renewal. ' +
      'Do NOT zero a plausibly-current relationship merely because you did not confirm a renewal — absence of ' +
      'confirmation is not staleness (the general rule above still applies), and a refused/budget-exhausted ' +
      'check counts as "could not verify," NOT as stale. When a standing relationship is the MAIN why-now and ' +
      'its currency is in doubt, do ONE deliberate currency check (apollo_news_search or WebSearch) — that is ' +
      'what catches a years-old deal dressed up as current. If you still cannot tell, keep it but treat an ' +
      'UNVERIFIED standing relationship as a WEAK why-now: do not let it ALONE lift a lead into A-tier; prefer ' +
      'a fresh corroborating signal. Prefer a fresh forward-looking trigger over a long-running standing one. ' +
      'Every hook/claim must be backed by the proof bank in `companyDoc` (the Drafter will be checked against it). ' +
      'DEFAULT to scoring directly from the data below. You MAY verify a SPECIFIC shaky fact with Apollo or ' +
      'WebSearch/WebFetch — but only a FEW, only where a check would change the tier/score. Prefer FREE ' +
      'apollo_people_search; the budgeted paid tools (apollo_company_search for name→domain, apollo_org_enrich / ' +
      'apollo_org_jobs / apollo_news_search for firmographics + why-now) are available when a check is worth a ' +
      'credit — they refuse once the budget is exhausted. Do NOT verify the whole pool; spend deliberately. ' +
      'OUTCOMES: `hookPerformance` (per-hook reply rates) and `conversionByTier` (per-tier reply rates) are real ' +
      'outreach results — lean reachability/timing toward tiers and hooks that have actually earned replies, but ' +
      'treat low-sample rates as weak signal. ' +
      'WEEK-OVER-WEEK CONTEXT: `salesRoundupTranscripts` (when present) are recent sales-meeting notes — read ' +
      'them ONLY to calibrate judgment: which signals/segments/hooks are landing this week, recurring ' +
      'objections, what is converting. Treat them like the PM learning slice. They are CONTEXT, NOT a citation ' +
      'source: never lift a number, claim, or result from a transcript into a score rationale, a matched proof ' +
      'point, or any draft-facing output — the proof bank (the `companyDoc` field) remains the ONLY citable ' +
      'source. Absent ⇒ score normally; their absence is never a penalty. ' +
      'PER-LEAD CADENCE: for each PURSUED lead, also return an optional `touchPlan` — the follow-up pace ' +
      'this lead should get, driven by the trigger’s time-sensitivity (the SAME Timing judgment you already made). ' +
      'A hard time-window (a launch/event in ~2 weeks, an RFP closing) → TIGHT: cadenceDays 4–6, often 2–3 ' +
      'touches, never pacing past the window. A standard why-now (funding, a new hire) → 6 days / 3 touches. An ' +
      'evergreen or standing relationship → LOOSE: 10–14 days, up to 4 touches. Bounds: cadenceDays 4–14, ' +
      'maxTouches 2–4 (out-of-range is clamped). OMIT touchPlan when unsure — the engine defaults to 6 days / 3 ' +
      'touches. Optionally add `touchAngles` (one short phrase per follow-up touch) + a one-line `cadenceRationale`. ' +
      'RE-ENGAGE WINDOW: also set `reEngageMonths` (1–3) — IF this whole sequence runs out with no reply, ' +
      'how long to cool down before checking for a FRESH why-now (it is re-qualification, never a re-send of this ' +
      'trigger). The SAME trigger-horizon judgment: a high-value account is worth the slot back SOONER (A-tier → 1, ' +
      'maybe 2); a slower-regenerating account waits LONGER for a genuinely new event (B/C → 2–3); a spent ' +
      'fast-moving signal (a launch/hire that has now played out) waits longer for the next one (toward 3); a ' +
      'still-mid-term standing relationship can come back sooner (1–2). Bounds 1–3 (clamped). OMIT when unsure — ' +
      'the engine defaults by tier (A→1, B/C→2–3). Optionally add a one-line `reEngageRationale`. ' +
      'SIZE FLOORS: when `deprioritization` (below) is present, each entry is a segment\'s size floor and it ' +
      'OUTRANKS the rubric — a company in that segment (and, when `appliesToVerticals` is set, in one of those ' +
      'verticals but not an `exceptVerticals` one) with fewer employees than `minEmployees` caps at C-tier / ' +
      'disposition nurture regardless of score. Same treatment for an unknown headcount that is clearly small by ' +
      'inspection. Name "deprioritized segment" in the rationale.' +
      (includeAudiencesDoc && audiencesDoc
        ? ' AUDIENCES (the `audiencesDoc` field): the ideal-customer segments with their pains and triggers — ' +
          'lean the ICP Fit score on the matching audience (its pain, buyer and triggers). Any figure in it is ' +
          'corroborating context for your rationale, never itself a citable draft-facing claim, and ONLY for a ' +
          'candidate in that SAME audience.'
        : ''),
    rubric: Object.fromEntries(
      Object.entries(ctx.config.rubricDimensions).map(([k, d]) => [k, { weight: d.weight, label: d.label, guide: d.guide }]),
    ),
    rubricWeights: ctx.config.rubricWeights,
    tiers: ctx.config.tiers,
    pursueThreshold: ctx.config.minScoreToPursue,
    channelOrder: ctx.config.preferredChannelOrder,
    hookCatalog: HOOK_CATALOG,
    candidates: pool,
    companyDoc,
    ...(includeAudiencesDoc && audiencesDoc ? { audiencesDoc } : {}),
    // The AE's scoped slice of the learnings (identity when scoped learnings are off).
    learnings: learningsViewFor('ae', ctx.learnings?.content ?? null, { enabled: ctx.config.scopedLearningsEnabled }),
    apolloPlaybook: ctx.apolloPlaybook?.content ?? null,
    salesRoundupTranscripts: ctx.salesRoundupTranscripts ?? null,
    hookPerformance: ctx.hookPerformance,
    conversionByTier: ctx.conversionByTier,
    deprioritization,
  });

  const { leads } = await runAgent({
    agent: 'ae',
    input,
    resultSchema: QualifyResultSchema,
    nowIso: ctx.nowIso,
    tools: w.tools,
    allowedToolNames: w.allowedToolNames,
    disallowedToolNames: w.disallowedToolNames,
    maxTurns: 24,
    onUsage: ctx.tokens.sink('qualify', 'ae'),
  });
  // Canonicalize the assigned hook id at the produce boundary: the injected hookCatalog steers the AE to a
  // canonical id, and this guarantees one (folding format and semantic drift, else the fallback hook) so
  // the database and the learning loop see one id per concept. A semantic or fallback collapse is logged
  // with the original so the brief surfaces off-catalog angles the AE attempted.
  const accountsByRef = new Map(pool.accounts.map((a) => [a.ref, a]));
  // Resolve segmentKey (and accountRef, defensively) from this segment's own input pool, keyed by
  // apolloContactId, never from the AE's echoed contact: the result schema has no `segmentKey`, so it
  // never survives parsing. `pool.contacts` is local data the AE cannot rewrite.
  const inputByContactId = new Map(pool.contacts.map((c) => [c.apolloContactId, c]));
  return leads.map((l) => {
    const c = canonicalizeHookId(l.assignedHookId);
    if (c.method === 'semantic' || c.method === 'fallback') {
      ctx.runLog.push(gap('qualify', `hook collapsed: '${c.original}' -> '${c.id}' (${c.method})`));
    }
    const touchPlan = clampTouchPlan(l.touchPlan, (m) => ctx.runLog.push(gap('qualify', m)));
    const withHook = { ...l, assignedHookId: c.id, touchPlan };
    const src = inputByContactId.get(l.contact.apolloContactId);
    // Code-enforced after the AE's own judgment: the prompt asks for this, the clamp guarantees it for
    // any known headcount.
    return clampDeprioritizedSegment(
      withHook,
      accountsByRef.get(src?.accountRef ?? l.contact.accountRef),
      ctx.config,
      (m) => ctx.runLog.push(gap('qualify', m)),
      src?.segmentKey ?? opts?.segmentKey,
    );
  });
}
