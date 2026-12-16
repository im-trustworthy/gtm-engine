// Nightly step: Brief (PM).
//
// Invokes the Analyst (recommend-only), assembles the Morning Brief, writes a
// learnings v+1 row (pending sign-off — single-writer = PM), and delivers the brief as a Linear
// comment/ticket. Must finish before deliverBy. Degrades gracefully — every step is best-effort.

import type { RunContext, QualifiedLead, StageResult, EnrichResult, MorningBrief, GapEntry, StrategyRec, KeyInsightBucket, ExhaustionLedgerEntry } from './types';
import { runAgent } from '../agents/run-agent';
import { wiringFor } from '../agents/tool-allowlist';
import { AnalystResultSchema } from '../agents/schemas';
import { assembleMorningBrief } from '../orchestrator/brief';
import { pmReviewQueueStats } from '../orchestrator/requests';
import { appendLearningsWithRetry, verifyDraftEditCitations } from '../integrations/supabase';
import type { Coordinator } from '../orchestrator/coordinator';
import { strategyId } from './strategy-id';
import { learningsViewFor } from './learnings-view';
import { activeExperiments, computeExperimentReadouts } from './experiments';
import { gap, errMsg } from './util';

export interface BriefArgs {
  /** PM-approved leads only. */
  leads: QualifiedLead[];
  heldByPm: { company: string; contact: string; reason: string }[];
  heldAtQa: { company: string; contact: string; reason: string }[];
  keyInsights: KeyInsightBucket[];
  stage: StageResult;
  enrich: EnrichResult;
  coordinator: Coordinator;
  /** Count of live sequences whose owed follow-up has stalled (staged, not sent past the grace). */
  awaitingSendCount?: number;
  /** Count of exhausted sequences surfaced for a fork decision this run (needs-disposition). */
  needsDispositionCount?: number;
  /** Drafts that failed first QA but passed after a revision round this run (rescued-by-revision). */
  rescuedByRevision?: number;
  /** DB-wide stock of A-tier email-channel contacts awaiting an email reveal (approve_to_enrich, no work_email). */
  awaitingEmailRevealCount?: number;
  gaps: GapEntry[];
}

/** Keep the exhaustion ledger a CAPPED rolling window so it compounds run-over-run without bloating the learnings
 *  doc injected into every agent. Exhaustion is rare (weeks apart), so a per-run snapshot would evaporate the
 *  signal on the next (empty) run — instead carry the prior active learning's entries forward and append this
 *  run's, keeping the most-recent EXHAUSTION_LEDGER_MAX. Defensive: a non-array prior value resets to []. */
export const EXHAUSTION_LEDGER_MAX = 50;
export function rollExhaustionLedger(ctx: RunContext): ExhaustionLedgerEntry[] {
  const prior = ctx.learnings?.content?.exhaustionLedger;
  const carried = Array.isArray(prior) ? (prior as ExhaustionLedgerEntry[]) : [];
  return [...carried, ...ctx.exhaustionLedger].slice(-EXHAUSTION_LEDGER_MAX);
}

/** Registry of learnings `content` keys that MUST survive the nightly rebuild. brief.ts rebuilds `content` FROM
 *  SCRATCH each night (appendLearningsWithRetry) and appends it as the new active version — so any key NOT listed
 *  here is silently CLOBBERED on the next nightly (the single most common way to lose durable state in this
 *  repo). Every feature that persists cross-run state in learnings registers its key(s) HERE.
 *
 *  CROSS-FILE CONTRACT (brief.ts ↔ orchestrator/requests.ts ↔ the adopt/consolidation lanes): the lanes
 *  that WRITE these keys BETWEEN nightly runs append their delta onto the freshest active learnings via
 *  appendLearningsWithRetry — requests.ts `logCoachingLesson` writes operatorCoaching/operatorCoachingSeen;
 *  the adopt/experiment/consolidation lanes write theirs. brief.ts must carry that delta forward or the
 *  nightly rebuild drops it. Keep this list in sync with those writers.
 *
 *  `kind` decides the accepted SHAPE; a missing key or a wrong-typed value is OMITTED (never carried, never
 *  throws), so a null/corrupt active version degrades to no carry-forward:
 *    - 'array'         — carried iff the active value is an Array. Covers BOTH the `…Seen`/id ledgers (capped
 *                        arrays of `${…}|${…}` dedup strings) AND the rich arrays-of-objects, since both are
 *                        arrays on the wire. Shallow-copied so a later mutation can't alias back into the parent.
 *    - 'arrayOrObject' — carried iff the active value is a non-null object (Array OR plain object), for a key
 *                        whose value may legitimately be a SINGLE object rather than a list: pendingConsolidation
 *                        holds one replace-not-append proposal, not a growing array. Primitives/null omitted.
 *
 *  PRECEDENCE: for a registered key the carried (active) value ALWAYS wins over a freshly-built value — so the
 *  keys brief() writes into its fresh content object must stay DISJOINT from this registry; brief() must never
 *  write a registered key into its fresh content (pinned by the brief.test.ts disjointness test).
 *
 *  DELIBERATELY ABSENT:
 *    - `pendingStrategyRecs` (the Analyst's recommend-only output) is rebuilt+REPLACED every night by design
 *      (recommend-only); listing it here would let stale recs compound as if adopted.
 *    - `exhaustionLedger` is ALSO durable but has its OWN carry path — rollExhaustionLedger reads the run-start
 *      ctx.learnings and the rolled result rides in the FRESH content. Registering it here would make this carry
 *      OVERWRITE the freshly-rolled ledger with the stale active copy, dropping each run's new exhaustion entries. */
export type PersistentKeyKind = 'array' | 'arrayOrObject';
export const PERSISTENT_LEARNINGS_KEYS = [
  // Operator mistake-coaching (orchestrator/requests.ts logCoachingLesson): the injected lesson blob + its dedup ledger.
  { key: 'operatorCoaching', kind: 'array' },
  { key: 'operatorCoachingSeen', kind: 'array' },
  // Adopt-strategy lane: the currently-adopted directives — membership IS the source of truth.
  { key: 'adoptedStrategy', kind: 'array' },
  // Ids the operator explicitly UN-adopted; consulted ONLY by the auto-adopt path so it never re-adopts them.
  { key: 'unadoptedIds', kind: 'array' },
  // Comment-level idempotency ledger for the adopt-gesture lane, keyed `${ticket}|${commentCreatedAt}` (capped 500 by its writer).
  { key: 'adoptGestureSeen', kind: 'array' },
  // Running experiments: array of experiment records.
  { key: 'experiments', kind: 'array' },
  // A SINGLE pending consolidation proposal — replace-not-append, so it may be one plain object, not a list.
  { key: 'pendingConsolidation', kind: 'arrayOrObject' },
  // Retired-lessons archive: array of records.
  { key: 'retiredLessons', kind: 'array' },
] as const satisfies readonly { key: string; kind: PersistentKeyKind }[];

/** Carry every registered PERSISTENT_LEARNINGS_KEYS value FORWARD from the active learnings into a freshly-rebuilt
 *  content object. The nightly brief rebuilds `content` from scratch; without this it would CLOBBER the durable
 *  state (coaching lessons + dedup ledger, adopted strategy, adopt-gesture ledger, experiments, …) that other
 *  lanes wrote between runs.
 *
 *  PURE + defensive — this runs inside the appendLearningsWithRetry build callback, which may execute up to 3× on
 *  CAS retry: it never mutates its inputs (fresh `out`, shallow-copied values), and a missing/wrong-typed active
 *  value is simply omitted, so a null/absent active version degrades to no carry-forward (never throws). */
export function carryForwardPersistent(
  content: Record<string, unknown>,
  activeContent: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const out = { ...content };
  for (const { key, kind } of PERSISTENT_LEARNINGS_KEYS) {
    const v = activeContent?.[key];
    if (Array.isArray(v)) {
      out[key] = [...v]; // ledger strings OR rich objects — shallow copy (inner refs shared, never mutated here)
    } else if (kind === 'arrayOrObject' && typeof v === 'object' && v !== null) {
      out[key] = { ...(v as Record<string, unknown>) }; // a single plain-object proposal (replace-not-append)
    }
    // else: missing / primitive / null → omit (never throw, never carry garbage)
  }
  return out;
}

/** Back-compat alias: brief-ledger.test.ts (and any earlier call site) imports `carryForwardCoaching`. Identical
 *  behavior — now driven by the full registry above, not just the two coaching keys. */
export const carryForwardCoaching = carryForwardPersistent;

/** Regen-dedup: drop any stamped rec whose id is already present in the operator's `adoptedStrategy`
 *  list. An adopted directive is BINDING now, not a pending suggestion (recommend-only no longer applies
 *  to it), so it must stop being re-recommended night after night — but an UNadopted rec (removed from
 *  `adoptedStrategy`, tracked only in `unadoptedIds`) is deliberately NOT filtered here and MAY resurface:
 *  the operator changed their mind once about a gesture, not about ever seeing the rec again, and
 *  `unadoptedIds` is consulted only by the auto-adopt path.
 *
 *  PURE + defensive: `adopted` arrives as `unknown` (a raw learnings-content value read off either the
 *  run-start ctx.learnings snapshot or a CAS parent) and is never assumed well-shaped — anything but an
 *  array of `{id}`-bearing objects degrades to "nothing adopted" (returns `recs` unchanged), so a
 *  corrupt/absent value never throws and never silently drops every recommendation. */
export function dropAdopted(recs: StrategyRec[], adopted: unknown): StrategyRec[] {
  if (!Array.isArray(adopted) || adopted.length === 0) return recs;
  const ids = new Set(
    adopted
      .map((a) => (a && typeof a === 'object' ? (a as Record<string, unknown>).id : undefined))
      .filter((id): id is string => typeof id === 'string'),
  );
  if (ids.size === 0) return recs;
  return recs.filter((r) => !ids.has(r.id));
}

/** Auto-adopt fires only at ≥ this many DISTINCT operator-edited drafts, code-verified. */
export const AUTO_ADOPT_MIN_DISTINCT_DRAFTS = 5;
/** Keep in sync with orchestrator/requests.ts MAX_ADOPTED_STRATEGY (same list, same cap — pinned equal
 *  by a test in requests.test.ts so the two can't drift). */
const MAX_ADOPTED_STRATEGY_BRIEF = 25;

export async function brief(ctx: RunContext, args: BriefArgs): Promise<MorningBrief> {
  const gaps: GapEntry[] = [...args.gaps];

  // Analyst — recommend only. Best-effort.
  let analystNote = '';
  let strategyRecs: StrategyRec[] = [];
  let editPatterns: Array<{ pattern: string; class: 'mechanical' | 'strategy'; draftEditIds: string[] }> = [];
  // The run-start snapshot of the operator's currently-adopted directives (from intake's ONE-TIME
  // getActiveLearnings read, same as every other agent's `learnings` this run). Surfaced to the Analyst as
  // its OWN top-level field (in addition to riding inside `learnings.adoptedStrategy`, which it already
  // does) so a directive the operator ratified is hard to miss — the Analyst's one job here is to NOT
  // re-propose it. Also the render-side filter source, below.
  const adoptedStrategy = Array.isArray(ctx.learnings?.content?.adoptedStrategy) ? ctx.learnings.content.adoptedStrategy : [];

  // Cell-vs-complement readouts for the ACTIVE experiments (flag off ⇒ no read, no input key).
  // Computed BEFORE the Analyst call: the readout is the data its conclude/extend recommendation stands on.
  let experimentReadouts: Awaited<ReturnType<typeof computeExperimentReadouts>>['readouts'] = [];
  if (ctx.config.experimentsEnabled) {
    const active = activeExperiments(ctx.learnings?.content ?? null);
    if (active.length > 0) {
      const r = await computeExperimentReadouts(active);
      experimentReadouts = r.readouts;
      for (const g of r.gaps) gaps.push(gap('brief', g));
    }
  }

  try {
    const w = wiringFor('analyst', ctx.creditAccountant);
    const input = JSON.stringify({
      task:
        'Summarize this run and propose RECOMMEND-ONLY strategy shifts (the operator decides). At low email ' +
        'volume, pool hook reads across channels and treat email-only A/B as directional. Ground your reads in ' +
        '`hookPerformance` + `conversionByTier` (real reply rates) — call out which hooks/tiers are actually ' +
        'earning replies vs. underperforming, but flag low-sample rates as directional. Never re-propose ' +
        'anything already in `adoptedStrategy` — the operator already adopted it. ' +
        '`recentOperatorEdits` (when present) are the operator\'s ACTUAL pre-send edits to staged drafts ' +
        '(staged vs sent, transport artifacts already normalized away): describe an edit pattern in your ' +
        'note/recommendations ONLY when 3+ edits show the SAME pattern — a single edit is an anecdote, ' +
        'not a lesson. ' +
        '`experimentReadouts` (when present) are cell-vs-complement outcome numbers per ACTIVE experiment: ' +
        'recommend conclude (cite the numbers) or extend per readout; below sampleTarget say DIRECTIONAL in ' +
        'the same sentence. You MAY propose a NEW experiment as a rec with kind:"experiment" (hypothesis, ' +
        'directive, targetCell {hookId/tier/channel}, sampleTarget) when a falsifiable question beats another ' +
        'untested opinion. Return a 2–3 line note.',
      qualifiedByTier: args.stage.dashboard.qualifiedByTier,
      byChannel: args.stage.dashboard.byChannel,
      leadsSample: args.leads.slice(0, 10).map((l) => ({ company: l.contact.companyName, tier: l.tier, hook: l.assignedHookId, channel: l.assignedChannel })),
      // The Analyst's scoped slice (flag off ⇒ identity): full coaching visibility (it must not
      // recommend against a rule), plumbing ledgers dropped.
      learnings: learningsViewFor('analyst', ctx.learnings?.content ?? null, { enabled: ctx.config.scopedLearningsEnabled }),
      adoptedStrategy,
      apolloPlaybook: ctx.apolloPlaybook?.content ?? null,
      hookPerformance: ctx.hookPerformance,
      conversionByTier: ctx.conversionByTier,
      // Operator pre-send edits (real edits only, 14d/cap 20, bodies pre-truncated at the read).
      // Row ids ride along so the schema-bound editPatterns can cite them. Omitted when empty (flag off /
      // nothing edited) so the input doesn't grow a dead key.
      ...(ctx.recentDraftEdits.length ? { recentOperatorEdits: ctx.recentDraftEdits } : {}),
      // Cell-vs-complement readouts per ACTIVE experiment (flag-gated above; omitted when none).
      // Below sampleTarget a readout is DIRECTIONAL — the Analyst must say so (honesty rule).
      ...(experimentReadouts.length ? { experimentReadouts } : {}),
    });
    const r = await runAgent({
      agent: 'analyst',
      input,
      resultSchema: AnalystResultSchema,
      nowIso: ctx.nowIso,
      tools: w.tools,
      allowedToolNames: w.allowedToolNames,
      disallowedToolNames: w.disallowedToolNames,
      maxTurns: 20,
      onUsage: ctx.tokens.sink('brief', 'analyst'),
    });
    analystNote = r.analystNote;
    // Stamp a deterministic id onto each rec CODE-SIDE (never in the agent's own schema, which stays
    // loose — see agents/schemas.ts AnalystResultSchema): `id = 'R-' + sha256(normalize(recommendation))
    // .slice(0,6)`. Deterministic so the SAME recommendation text, re-derived by the Analyst (which has no
    // memory of its own past output) on a LATER night, resolves to the SAME id — the operator's
    // `adopt R-xxxxxx` gesture keeps meaning the same thing, and the regen-dedup filters below can recognize
    // "the operator already adopted this one". `id` LAST in the spread: if the model ever returns its own
    // `id` field (today's zod schema strips unknown keys, but never rely on that), the stamped id must win.
    // Experiment recs hash over the HYPOTHESIS (the falsifiable core; the directive/prose may be
    // reworded night to night) with the X- prefix, so `adopt X-…` rides the same adopt-gesture lane.
    strategyRecs = r.strategyRecs.map((rec) => ({
      ...rec,
      id: rec.kind === 'experiment' ? strategyId('X', rec.hypothesis ?? rec.recommendation) : strategyId('R', rec.recommendation),
    }));
    editPatterns = r.editPatterns ?? [];
  } catch (e) {
    gaps.push(gap('brief', `analyst skipped: ${errMsg(e)}`));
  }

  // Auto-adopt MECHANICAL edit patterns, code-verified. The Analyst PROPOSES; code
  // VERIFIES (never trust model arithmetic): the class filter is code-side (strategy NEVER auto-adopts
  // no matter what the model claims), the cited draft_edits ids are checked against real rows
  // (normalized_identical=false), and the threshold counts DISTINCT drafts — 5 ids pointing at 3
  // drafts do not qualify. Verification happens HERE (a DB read has no place inside the pure CAS
  // callback below); the latch checks (already-adopted / operator-vetoed) happen INSIDE the callback
  // against the freshest parent. Id = the strategy-id scheme over the RULE text (not the prose observation),
  // so a rephrased observation of the same rule keeps the same id night over night.
  const autoAdoptCandidates: Array<{ id: string; rule: string; citedDraftEdits: string[]; distinctDrafts: number }> = [];
  if (ctx.config.autoAdoptMechanicalEnabled && editPatterns.length > 0) {
    for (const p of editPatterns.filter((p) => p.class === 'mechanical')) {
      try {
        const verified = await verifyDraftEditCitations(p.draftEditIds);
        const distinct = new Set(verified.map((v) => v.draftId));
        if (distinct.size >= AUTO_ADOPT_MIN_DISTINCT_DRAFTS) {
          autoAdoptCandidates.push({ id: strategyId('R', p.pattern), rule: p.pattern, citedDraftEdits: verified.map((v) => v.id), distinctDrafts: distinct.size });
        } else {
          // Declined LOUDLY, never silently — the gap names the shortfall vs what the Analyst cited.
          gaps.push(gap('brief', `auto-adopt declined "${p.pattern.slice(0, 60)}": ${distinct.size}/${AUTO_ADOPT_MIN_DISTINCT_DRAFTS} distinct verified drafts (cited ${p.draftEditIds.length})`));
        }
      } catch (e) {
        gaps.push(gap('brief', `auto-adopt verification failed ("${p.pattern.slice(0, 40)}"): ${errMsg(e)}`));
      }
    }
  }

  // Regen-dedup (RENDER side) — drop any rec the operator has already adopted from what's SHOWN in
  // tonight's brief (it's binding now, not a pending suggestion; re-showing it under "NEEDS YOUR SIGN-OFF"
  // would misrepresent it as still awaiting a decision). Filtered against the RUN-START learnings snapshot
  // (ctx.learnings, loaded once at intake) — the SAME snapshot every other agent reads this run — not the
  // freshest CAS parent (that read happens only inside the appendLearningsWithRetry callback below, for the
  // PERSISTED pendingStrategyRecs). The two sources can in theory diverge for the few minutes of a single
  // run (an adopt landing mid-run, after intake but before this append), in which case the rendered
  // markdown and the persisted content briefly disagree by one entry; accepted as the simpler choice,
  // consistent with every other agent's view of learnings this run, over threading the CAS parent up into
  // what is otherwise a pure renderer (assembleMorningBrief takes no Supabase dependency today, by design).
  // ACTIVE experiments dedupe from the pending list exactly like adopted
  // strategy: a re-derived hypothesis resolves to the same X- id, and re-showing a running experiment
  // as adoptable misrepresents it. dropAdopted matches on ids, so the experiments list slots straight in.
  const renderedStrategyRecs = dropAdopted(dropAdopted(strategyRecs, adoptedStrategy), activeExperiments(ctx.learnings?.content ?? null));

  // Auto-adopt render side — show the candidates the RUN-START snapshot says will adopt (same snapshot-vs-CAS
  // divergence note as the regen-dedup above: the callback below re-derives authoritatively).
  const runStartAdoptedIds = new Set(adoptedStrategy.map((a) => (a && typeof a === 'object' ? String((a as Record<string, unknown>).id ?? '') : '')));
  const runStartVetoed = new Set(Array.isArray(ctx.learnings?.content?.unadoptedIds) ? (ctx.learnings.content.unadoptedIds as string[]) : []);
  const autoAdoptedForRender = autoAdoptCandidates
    .filter((c) => !runStartAdoptedIds.has(c.id) && !runStartVetoed.has(c.id))
    .map((c) => ({ id: c.id, rule: c.rule, distinctDrafts: c.distinctDrafts }));
  // Cap-eviction visibility: the write below slices the OLDEST entries
  // off the 25-directive cap — possibly manually-adopted binding directives, a silent binding→
  // non-binding downgrade unless named. Predicted HERE on the run-start snapshot (a gap pushed inside
  // the CAS callback runs after render and could never reach the brief); the same documented
  // snapshot-vs-CAS divergence window as every render-side read above.
  const projectedLen = adoptedStrategy.length + autoAdoptedForRender.length;
  if (autoAdoptedForRender.length > 0 && projectedLen > MAX_ADOPTED_STRATEGY_BRIEF) {
    const evictIds = adoptedStrategy
      .slice(0, projectedLen - MAX_ADOPTED_STRATEGY_BRIEF)
      .map((a) => (a && typeof a === 'object' ? String((a as Record<string, unknown>).id ?? '(unknown)') : '(unknown)'));
    gaps.push(gap('brief', `auto-adopt cap eviction: ${evictIds.join(', ')} dropped off the ${MAX_ADOPTED_STRATEGY_BRIEF}-directive cap — re-adopt from a future brief if still wanted`));
  }

  // GTM_PM_REVIEW_QUEUE — the 'PM Review' column worked as a queue (orchestrator/requests.ts, the hourly
  // requests cron). Best-effort + flag-gated: off ⇒ never call listPmReviewCards (zero new Linear reads,
  // byte-identical brief); a read failure renders as 0/0 rather than blocking the brief.
  let pmReviewQueueCount = 0;
  let pmReviewQueueUnanswered = 0;
  if (ctx.config.pmReviewQueueEnabled) {
    try {
      const cards = await args.coordinator.listPmReviewCards();
      const stats = pmReviewQueueStats(cards);
      pmReviewQueueCount = stats.total;
      pmReviewQueueUnanswered = stats.unanswered;
    } catch (e) {
      gaps.push(gap('brief', `PM Review queue read failed: ${errMsg(e)}`));
    }
  }

  const mb = assembleMorningBrief({
    ctx,
    leads: args.leads,
    stage: args.stage,
    enrich: args.enrich,
    analystNote,
    strategyRecs: renderedStrategyRecs,
    keyInsights: args.keyInsights,
    heldByPm: args.heldByPm,
    heldAtQa: args.heldAtQa,
    awaitingSendCount: args.awaitingSendCount,
    needsDispositionCount: args.needsDispositionCount,
    rescuedByRevision: args.rescuedByRevision,
    awaitingEmailRevealCount: args.awaitingEmailRevealCount,
    autoAdoptedMechanical: autoAdoptedForRender,
    pmReviewQueueCount,
    pmReviewQueueUnanswered,
    gaps: gaps.map((g) => `[${g.phase}] ${g.message}`),
  });

  // Persist learnings as the new ACTIVE version (auto-activate) so the next run injects it into every
  // agent and the team compounds. Atomic + race-safe (migration 0020): each attempt re-reads
  // the FRESHEST parent (so coaching written by the requests lane SINCE this run began — even mid-append — is
  // carried forward, not clobbered) and the RPC only lands if that parent is still the newest.
  try {
    await appendLearningsWithRetry((parent) => {
      // Enriched content: the qualitative analyst note + the real outcome snapshot, so next run's
      // agents read both the strategy AND the hard reply numbers. Populates the long-declared
      // hookPerformance/conversionByTier learnings fields. The exhaustion FAILURE ledger rides
      // along here (ONE append/run — never per-close) so it reaches every agent next run. carryForwardPersistent
      // preserves every registered durable key (operator coaching + dedup ledger, and the adopt/
      // consolidation keys) so the nightly rebuild never drops them.
      // `pendingStrategyRecs`, not `strategyRecs`: these are the Analyst's recommendations AWAITING the
      // operator's sign-off (recommend-only). Under the old key, agents read them as if they were adopted
      // strategy. The key name now carries the authority level; prompts teach
      // "pending = suggestions, never rules" (older learnings versions may still carry the legacy key).
      // NB: pendingStrategyRecs is intentionally NOT registered — it is REPLACED here every night, never carried.
      // Regen-dedup (WRITE side): filtered against `parent?.content?.adoptedStrategy` — the FRESHEST
      // parent this specific build attempt just read (may run up to 3× on a CAS retry) — never the run-start
      // ctx.learnings snapshot used for the render above. This is the source of truth for what's actually
      // persisted; dropAdopted is pure (reads only its arguments) so re-running this callback on a re-read
      // parent is deterministic, per the CAS-merge purity contract every learnings writer here follows.
      const content = carryForwardPersistent(
        {
          pendingStrategyRecs: dropAdopted(dropAdopted(strategyRecs, parent?.content?.adoptedStrategy), activeExperiments((parent?.content ?? null) as Record<string, unknown> | null)),
          analystNote,
          hookPerformance: ctx.hookPerformance,
          conversionByTier: ctx.conversionByTier,
          exhaustionLedger: rollExhaustionLedger(ctx),
        },
        parent?.content ?? null,
      );

      // Auto-adopt write side — apply the VERIFIED auto-adopt candidates against the FRESHEST parent's ledgers
      // (pure: candidates were fixed above; membership re-derives from `content`, which derives from
      // `parent`, so a CAS re-run is deterministic). The two latches, per spec:
      //   • already in adoptedStrategy → skip (a nightly re-derivation must not duplicate);
      //   • in unadoptedIds → skip FOREVER (the operator reversed it once; auto never re-adopts — only a
      //     manual `adopt` can, which also clears the id from unadoptedIds in the adopt-gesture lane).
      // adoptedAt = ctx.nowIso (run-fixed — a Date.now() here would break the CAS purity contract).
      if (autoAdoptCandidates.length > 0) {
        const adopted = Array.isArray(content.adoptedStrategy) ? [...(content.adoptedStrategy as Array<Record<string, unknown>>)] : [];
        const vetoed = new Set(Array.isArray(content.unadoptedIds) ? (content.unadoptedIds as string[]) : []);
        for (const c of autoAdoptCandidates) {
          if (vetoed.has(c.id) || adopted.some((a) => a.id === c.id)) continue;
          adopted.push({
            id: c.id,
            recommendation: c.rule,
            supportingData: `auto-adopted: ${c.distinctDrafts} distinct operator-edited drafts (code-verified against draft_edits)`,
            adoptedAt: ctx.nowIso,
            ticket: null, // no gesture ticket — this is the auto lane
            class: 'mechanical',
            adoptedBy: 'auto',
            citedDraftEdits: c.citedDraftEdits,
          });
        }
        // Cap slice: oldest evicted; auto candidates append last, so the new rule itself never evicts.
        // Eviction VISIBILITY is handled render-side above (a gap pushed here, inside the CAS callback,
        // runs after the brief was rendered and could never reach it).
        content.adoptedStrategy = adopted.slice(-MAX_ADOPTED_STRATEGY_BRIEF);
        // Re-filter the pending recs against the POST-auto-adopt list: if the Analyst also proposed the
        // same text as an ordinary rec, its id now reads as adopted and must not render as pending next run.
        content.pendingStrategyRecs = dropAdopted(content.pendingStrategyRecs as StrategyRec[], content.adoptedStrategy);
      }

      return { content, summary: `run ${ctx.idempotencyKey}`, writtenBy: 'PM', sourceRunId: ctx.runId };
    });
  } catch (e) {
    gaps.push(gap('brief', `learnings append skipped: ${errMsg(e)}`));
  }

  // Deliver the brief to its dedicated "Daily Brief" column (not mixed in with prospect tickets).
  // Idempotent by title, and refreshed on a same-day re-run so it always shows the latest brief.
  const ticketId = await args.coordinator.ensureTitledTicket(`Morning Brief — ${ctx.nowIso.slice(0, 10)}`, mb.markdown, 'Daily Brief');
  if (ticketId) {
    process.stderr.write(`  ✉ brief delivered to Linear (ticket ${ticketId})\n`);
  } else {
    process.stderr.write('  ✉ brief NOT delivered to Linear (not configured or failed) — see stdout / run gaps\n');
    gaps.push(gap('brief', 'brief not delivered to Linear (not configured) — see stdout'));
  }

  return mb;
}
