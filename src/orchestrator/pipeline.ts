// PM pipeline runner: a sequential pipeline, one orchestrator, low concurrency.
//
// Runs the 8 phases in order. Every phase is wrapped so a single failure logs a gap and the run
// continues with a safe fallback — the run NEVER aborts and always produces a Morning Brief
// (degrade gracefully). Phase A dry-run is the default safety posture.
//
// SAFETY: assertAgentAuth() refuses to run when the Claude credentials don't match GTM_AUTH_MODE.

import { validateConfig, type Config } from '../config';
import { assertAgentAuth } from '../guardrails/index';
import type { RunContext, MorningBrief, IntakeResult, CandidatePool, QualifiedLead, EnrichResult, DraftPackage, QaResult, QaFlag, Draft, StageResult, Tier, Channel } from '../pipeline/types';
import { errMsg, draftKey, dropClobberedFlagged, buildIdempotencyKey, touchNumberOf, pairRevisedByIdentity } from '../pipeline/util';
import { openRunState, closeRunState, insertRunMetrics, upsertRunMemory, failRunState, upsertDraft, setContactStatus, getAwaitingSendStalls, getCampaignsAwaitingDisposition, markCampaignNeedsDisposition, getCampaignsNeedingGrace, countAwaitingEmailReveal } from '../integrations/supabase';
import { Coordinator, classifyQaHold } from './coordinator';
import { recommendDisposition, formatDispositionComment } from './disposition';
import { enactDisposition } from './disposition-enact';
import { dispositionGestureFor } from './approvals';
import { CreditAccountant } from '../agents/credit-accountant';
import { TokenAccountant } from '../agents/token-accountant';
import { openTickets, advanceDrafting, advanceQa, postRevealsToTickets } from './ticket-lifecycle';
import { assembleMorningBrief } from './brief';
import { defaultModelChoice } from '../agents/model-policy';
import { intake } from '../pipeline/intake';
import { source } from '../pipeline/source';
import { qualify } from '../pipeline/qualify';
import { reEngagePhase } from './re-engage';
import { recyclePhase } from './recycle';
import { enrich as enrichPhase } from '../pipeline/enrich';
import { draft, redraft } from '../pipeline/draft';
import { crmFilter } from '../pipeline/crm-filter';
import { qa as qaPhase } from '../pipeline/qa';
import { reviewOne } from '../pipeline/review';
import { stage as stagePhase } from '../pipeline/stage';
import { brief as briefPhase } from '../pipeline/brief';
import type { ReviewedLead } from '../pipeline/types';

export interface PipelineOptions {
  triggerSource: 'cron' | 'linear_run_now' | 'endpoint' | 'campaign';
  /** Weekend board pickup: run ONLY intake reconciliation (send/reply detection → ignite/stop +
   *  board moves) + the awaiting-send sweep, then stop — no sourcing, no brief, no Apollo spend. Default false. */
  reconcileOnly?: boolean;
}

/** Reject with a clear error if `p` doesn't settle within `ms`. JS can't truly cancel the underlying
 *  work — it keeps running until the process exits — but the awaiter unblocks, which is what lets a hung
 *  phase/run be abandoned. The timer is cleared once the race settles so it never leaks/keeps the loop alive. */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout: ${label}`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

async function safe<T>(ctx: RunContext, name: string, fn: () => Promise<T>, fallback: T): Promise<T> {
  const started = Date.now();
  process.stderr.write(`▶ ${name}\n`);
  try {
    // Per-phase ceiling: a hung agent/API turns into a gap + fallback instead of blocking the run.
    // The Agent SDK's own 8-min per-turn timeout is the inner bound; this is the
    // per-phase outer bound. 0 disables.
    const phaseLimitMs = ctx.config.maxPhaseMinutes * 60_000;
    const r = phaseLimitMs > 0 ? await withTimeout(fn(), phaseLimitMs, `phase ${name} exceeded ${ctx.config.maxPhaseMinutes}m`) : await fn();
    process.stderr.write(`  ✓ ${name} (${Math.round((Date.now() - started) / 1000)}s)\n`);
    return r;
  } catch (e) {
    process.stderr.write(`  ✗ ${name}: ${errMsg(e)}\n`);
    ctx.runLog.push({ phase: name, message: errMsg(e), atIso: new Date().toISOString() });
    return fallback;
  }
}

const emptyTiers = (): Record<Tier, number> => ({ A: 0, B: 0, C: 0, D: 0 });
const emptyChannels = (): Record<Channel, number> => ({ email: 0, linkedin: 0, x: 0 });

function emptyStage(): StageResult {
  return {
    emailDrafts: [],
    sendQueue: [],
    apolloUpserts: 0,
    supabaseUpserts: 0,
    sheetRefreshed: false,
    dashboard: { qualifiedByTier: emptyTiers(), byChannel: emptyChannels(), notes: [] },
    strategyRecs: [],
    gaps: [],
  };
}

// draftKey (stable draft identity across the revision round-trip) lives in pipeline/util.ts so it
// can be unit-tested alongside dropClobberedFlagged.

// ── Revision loop ──
// QA flagged some drafts as fixable craft issues. Bounce them back to the Drafter (one round by default,
// up to GTM_QA_REVISE_ROUNDS), re-QA the revised drafts (re-assembled into their full A/B package so QA can
// still judge variant difference), then merge: originally-passed drafts carry forward untouched; a revised
// draft that passes re-QA joins `passed`; one that still fails after the last round is downgraded to `flagged`.
async function reviseOnce(
  ctx: RunContext,
  qaResult: QaResult,
  packages: DraftPackage[],
  leads: QualifiedLead[],
): Promise<QaResult> {
  const leadById = new Map(leads.map((l) => [l.contact.apolloContactId, l]));

  // Default 1 round = a single revision loop; up to 2 (config-clamped) re-enters the SAME
  // redraft→re-QA cycle only for a still-failing revised draft. Belt-and-suspenders clamp in case a caller
  // hands an out-of-range config (loadConfig already clamps [1,2]).
  const rounds = Math.min(2, Math.max(1, ctx.config.qaReviseRounds ?? 1));
  const revisionCount = qaResult.revisionRequests.length;

  const passed: Draft[] = [...qaResult.passed];
  const flagged: QaFlag[] = [...qaResult.flagged];
  let fixed = 0;

  // latestByKey: the newest revised draft for every touched draft (rescued OR still-pending), keyed by its
  // STABLE (original) draftKey — so each round's package view swaps in the latest version of BOTH the
  // still-failing draft AND any A/B sibling rescued in an earlier round (never a stale original flawed
  // sibling). draftKey stays stable across rounds ONLY because we re-stamp identity below.
  const latestByKey = new Map<string, Draft>();
  // The freshest view of every package: originals with the latest revisions overlaid. Fed to BOTH redraft
  // (so round-2 siblingDrafts reflect round-1 revisions, not stale originals) and the re-QA reconstruction.
  // Round 1 is identical to the originals — latestByKey is empty, the overlay is a no-op.
  const latestPackages = (): DraftPackage[] => packages.map((p) => ({ apolloContactId: p.apolloContactId, drafts: p.drafts.map((d) => latestByKey.get(draftKey(d)) ?? d) }));

  // pending: revision requests not yet rescued. `origReq.reason` (the FIRST QA reason) is preserved for the
  // final hold text so classifyQaHold still classifies on the original reason; `reason` is the freshest QA
  // feedback fed to the next redraft; `current` is the latest draft to revise.
  let pending = qaResult.revisionRequests.map((req) => ({ origReq: req, current: req.draft, reason: req.reason, guardrail: req.guardrail }));
  let completedRounds = 0;

  for (let round = 1; round <= rounds && pending.length > 0; round++) {
    // A mid-round agent throw (redraft / re-QA) must NOT discard earlier rounds' COMPLETED rescues: letting
    // the throw escape would trip the caller's safe() fallback, reverting already-PASSED revisions to flagged originals (and, when first QA
    // passed zero drafts, terminally holding the lead on an unrelated infra failure). Catch → keep all
    // accumulated state (passed rescues, latestByKey, pending) and stop looping; the entries still pending
    // are flagged below per how many FULL rounds they actually completed.
    try {
      // 1. Drafter revises ONLY the still-flagged drafts, each addressing its latest QA reason.
      const reqsForRound: QaFlag[] = pending.map((p) => ({ draft: p.current, reason: p.reason, guardrail: p.guardrail }));
      const revised = await redraft(ctx, reqsForRound, leadById, latestPackages());
      // Two-pass pairing + identity re-stamp (pairRevisedByIdentity): exact draftKey match first (order-
      // independent), then a same-contact index fallback for an identity-MUTATED return — so a dropped/reordered
      // batch item can NEVER stamp contact X's identity onto contact Y's copy (a nightly redraft batch can span
      // many contacts), and a model that drops isFollowup/variantId still can't make us silently re-QA the
      // ORIGINAL flawed draft. An unpaired request keeps no entry (→ `?? current` fallback re-flags the
      // original — safe degradation). Only subject/body/proof change on a revision.
      for (const [k, stamped] of pairRevisedByIdentity(reqsForRound, revised)) latestByKey.set(k, stamped);

      // 2. Re-assemble each affected prospect's FULL package (latest revisions swapped in, passing siblings
      //    kept) and re-QA ONCE this round so the A/B difference check still has both variants. `leads` rides
      //    along so the re-QA judges with the SAME prospect context as the first pass.
      const affected = new Set(reqsForRound.map((r) => r.draft.apolloContactId));
      const reconstructed: DraftPackage[] = latestPackages().filter((p) => affected.has(p.apolloContactId));

      const roundQa = await qaPhase(ctx, reconstructed, leads);
      const roundPassedKeys = new Set(roundQa.passed.map(draftKey));
      const roundReasonByKey = new Map([...roundQa.revisionRequests, ...roundQa.flagged].map((f) => [draftKey(f.draft), f.reason]));

      // 3. Partition: a revised draft that passes THIS round is rescued (trust its verdict, no re-loop); one
      //    still failing carries to the next round (if any) with the latest draft + freshest QA reason.
      const nextPending: typeof pending = [];
      for (const p of pending) {
        const k = draftKey(p.origReq.draft);
        const cur = latestByKey.get(k) ?? p.current;
        if (roundPassedKeys.has(k)) {
          passed.push(cur);
          fixed++;
        } else {
          nextPending.push({ origReq: p.origReq, current: cur, reason: roundReasonByKey.get(k) ?? p.reason, guardrail: p.guardrail });
        }
      }
      pending = nextPending;
      completedRounds = round;
    } catch (e) {
      ctx.runLog.push({
        phase: 'qa:redraft',
        message: `revision round ${round} failed — keeping ${fixed} completed rescue(s), ${pending.length} draft(s) fall back to flagged: ${errMsg(e)}`,
        atIso: new Date().toISOString(),
      });
      break;
    }
  }

  // Anything still pending is flagged with its ORIGINAL reason (classifyQaHold depends on it). An entry that
  // completed ≥1 FULL revision round gets the "Still failing QA after <N>" prefix (N = rounds actually
  // completed, not configured — an aborted round doesn't count); if the FIRST round aborted, no revision ever
  // completed, so the plain original reason is used — the same text as the caller's safe() fallback.
  const revisionWord = completedRounds === 1 ? 'one revision' : `${completedRounds} revisions`;
  for (const p of pending) {
    flagged.push({
      draft: p.current,
      reason: completedRounds === 0 ? p.origReq.reason : `Still failing QA after ${revisionWord} — ${p.origReq.reason}`,
      guardrail: p.guardrail,
    });
  }

  // Only a draft STILL failing after its revision(s) is a real gap — a successful rescue is normal operation,
  // not a problem, so it shouldn't inflate the run's gap count.
  const stillHeld = pending.length;
  if (stillHeld > 0) {
    ctx.runLog.push({
      phase: 'qa:redraft',
      message: `${stillHeld} of ${revisionCount} revised draft(s) still failed QA`,
      atIso: new Date().toISOString(),
    });
  }

  // Telemetry — rescued-by-revision count, surfaced in the nightly Morning Brief run summary.
  ctx.qaRescuedCount += fixed;
  return { passed, flagged, revisionRequests: [], summary: qaResult.summary };
}

/** Bounded-concurrency map — runs at most `limit` of `fn` at once, preserving input order. */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as T, i);
    }
  };
  const workers = Math.min(Math.max(1, limit), items.length || 1);
  await Promise.all(Array.from({ length: workers }, worker));
  return results;
}

export interface LeadOutcome {
  reviewed: ReviewedLead | null;
  heldAtQa: { company: string; contact: string; reason: string } | null;
  packages: DraftPackage[];
  /** The qualified lead (carries contactUuid for CRM-capture). */
  lead: QualifiedLead;
  /** This contact's FINAL drafts by QA disposition — persisted to the drafts table (CRM-as-record). */
  qaPassed: Draft[];
  qaFlagged: Draft[];
  /** Why this lead was held (QA or PM); null when PM-approved. */
  holdReason: string | null;
}

// One lead's independent chain (per-lead pipeline): Draft → QA → one-revision → PM sign-off, advancing
// ITS OWN ticket as each step finishes. Run concurrently with other leads' chains (bounded by
// config.pipelineConcurrency). Every step is safe()-wrapped so one lead failing never blocks the rest.
//
// Persistence is PER-LEAD, not an end-of-run batch: the chain computes the outcome, then persists THIS
// lead's drafts + held disposition before returning. The bulk of the run is these chains; with a single
// end-of-run batch, any mid-run death (OOM, deploy, crash) would lose EVERY completed lead's drafts.
// Persisting here caps the loss at the one in-flight lead. Idempotent writes ⇒ a clean re-trigger re-persists the rest.
//
// CONCURRENCY: chains run under mapPool(config.pipelineConcurrency), so these persists overlap. They never
// contend — leads are unique by apolloContactId (source dedup), so each writes a distinct contact's rows;
// upsertDraft (onConflict draft identity) and setContactStatus are idempotent regardless. SCOPE: only
// drafts + held-status move per-lead. dedupe (stage.ts) stays stage-time BY DESIGN — a lead that never
// staged must not be suppressed next run — and run_state close is the terminal run summary; neither is the
// expensive per-lead work a crash would lose, so both correctly remain end-of-run.
export async function runLeadChain(ctx: RunContext, lead: QualifiedLead, enrichResult: EnrichResult, coordinator: Coordinator): Promise<LeadOutcome> {
  const outcome = await computeLeadOutcome(ctx, lead, enrichResult, coordinator);
  // Best-effort + per-row safe inside persistOneLeadCrm; the safe() wrapper catches anything else so a
  // persist failure only logs a gap — the lead still flows to Stage/Brief (CRM-as-record is non-blocking).
  await safe(ctx, `crm-capture:${lead.contact.companyName}`, () => persistOneLeadCrm(ctx, outcome), undefined);
  return outcome;
}

// The COMPUTE half of a lead's chain (no persistence — see runLeadChain): Draft → QA → one-revision → PM
// sign-off, advancing its ticket as each step finishes. Returns the lead's outcome for the caller to persist.
async function computeLeadOutcome(ctx: RunContext, lead: QualifiedLead, enrichResult: EnrichResult, coordinator: Coordinator): Promise<LeadOutcome> {
  const c = lead.contact;
  const tag = c.companyName;

  // Draft (this lead only) → advance its ticket to Drafting.
  const packages = await safe(ctx, `draft:${tag}`, () => draft(ctx, [lead], enrichResult), [] as DraftPackage[]);
  await safe(ctx, `ticket:drafting:${tag}`, () => advanceDrafting(coordinator, [lead], packages), undefined);

  // No draft produced (drafter failed/skipped) → hold; don't waste a QA call on nothing. Move the ticket
  // OUT of 'Drafting' to 'Trash' (label 'no-draft') so it doesn't strand in the WIP column.
  if (packages.reduce((n, p) => n + p.drafts.length, 0) === 0) {
    ctx.runLog.push({ phase: 'draft', message: `no draft produced for ${c.companyName}`, atIso: new Date().toISOString() });
    if (lead.ticketId)
      await safe(ctx, `ticket:hold:${tag}`, () => coordinator.holdTicket(lead.ticketId!, 'no-draft', 'PM — HELD ⛔ (no draft)', `Drafter produced no draft for ${c.companyName}.`), undefined);
    return { reviewed: null, heldAtQa: { company: c.companyName, contact: `${c.firstName} ${c.maskedLastName}`, reason: 'Drafter produced no draft' }, packages, lead, qaPassed: [], qaFlagged: [], holdReason: 'Drafter produced no draft' };
  }

  // QA (+ one revision if QA asked for it) → advance its ticket to QA.
  let qaResult = await safe(ctx, `qa:${tag}`, () => qaPhase(ctx, packages, [lead]), { passed: [], flagged: [], revisionRequests: [], summary: 'QA did not run.' } as QaResult);
  if (qaResult.revisionRequests.length > 0) {
    qaResult = await safe(ctx, `qa:redraft:${tag}`, () => reviseOnce(ctx, qaResult, packages, [lead]), {
      passed: qaResult.passed,
      flagged: [...qaResult.flagged, ...qaResult.revisionRequests],
      revisionRequests: [],
      summary: qaResult.summary,
    });
  }
  await safe(ctx, `ticket:qa:${tag}`, () => advanceQa(coordinator, [lead], qaResult), undefined);

  const qaFlagged = qaResult.flagged.filter((f) => f.draft.apolloContactId === c.apolloContactId).map((f) => f.draft);
  const passedDrafts = qaResult.passed.filter((d) => d.apolloContactId === c.apolloContactId);
  if (passedDrafts.length === 0) {
    const reasons = [...new Set(qaResult.flagged.map((f) => (f.guardrail ? `${f.reason} (${f.guardrail})` : f.reason)))];
    // QA rejected every draft → move the ticket OUT of 'QA' to its terminal bucket. The category (and so
    // Trash vs Canceled) is derived from the guardrail/reason text since QA fails never reach the PM agent.
    if (lead.ticketId) {
      const category = classifyQaHold(qaResult.flagged.map((f) => ({ reason: f.reason, guardrail: f.guardrail })));
      await safe(ctx, `ticket:hold:${tag}`, () => coordinator.holdTicket(lead.ticketId!, category, 'PM — HELD ⛔ (QA)', reasons.length ? reasons.join('; ') : 'No draft passed QA'), undefined);
    }
    return {
      reviewed: null,
      heldAtQa: reasons.length ? { company: c.companyName, contact: `${c.firstName} ${c.maskedLastName}`, reason: reasons.join('; ') } : null,
      packages,
      lead,
      qaPassed: [],
      qaFlagged,
      holdReason: reasons.length ? reasons.join('; ') : 'No draft passed QA',
    };
  }

  // PM sign-off for THIS prospect → its ticket advances PM Review → Ready for Review if approved.
  const reviewed = await safe(ctx, `review:${tag}`, () => reviewOne(ctx, lead, passedDrafts, coordinator), {
    lead,
    drafts: passedDrafts,
    ticketId: lead.ticketId ?? null,
    approved: false,
    pmReason: 'review failed — held',
    pmConcerns: [],
  });
  return { reviewed, heldAtQa: null, packages, lead, qaPassed: passedDrafts, qaFlagged, holdReason: reviewed.approved ? null : reviewed.pmReason };
}

// CRM-as-record: persist ONE lead's drafts + final disposition so Supabase — not just Linear comments —
// holds everything found. Drafts carry the qa → review → send lifecycle the approval interface writes into.
// Called PER-LEAD from runLeadChain the moment a lead's chain finishes (not an end-of-run batch), so a
// mid-run death loses at most the in-flight lead. Best-effort and per-row safe: a missing table (migration
// 0004) or one bad row only logs a gap; the run never aborts. Approved leads get status='ready_for_review'
// from Stage, so we only set the 'held' status/reason here for the rest. Idempotent (upsertDraft on draft identity, setContactStatus by
// contact) ⇒ a re-trigger after a partial death re-persists already-completed leads cleanly, no dups.
export async function persistOneLeadCrm(ctx: RunContext, o: LeadOutcome): Promise<void> {
  const c = o.lead.contact;
  const approved = o.reviewed?.approved === true;
  const reviewStatusFor = (passed: boolean): 'approved' | 'held' | 'pending' =>
    !passed ? 'pending' : approved ? 'approved' : o.reviewed ? 'held' : 'pending';

  if (o.lead.contactUuid) {
    const contactUuid = o.lead.contactUuid;
    // Passed wins over flagged on the same draft identity: a malformed QA result that lists one draft
    // in BOTH would otherwise let the later flagged upsert clobber a passed (PM-approved) row.
    // dropClobberedFlagged(passed, flagged) encodes that (pipeline/util.ts).
    const persist = (d: Draft, qaStatus: 'passed' | 'flagged') =>
      upsertDraft({
        contact_id: contactUuid,
        run_id: ctx.runId,
        channel: d.channel,
        variant_id: d.variantId,
        hook_id: d.hookId,
        is_followup: d.isFollowup,
        touch_number: touchNumberOf(d), // migration 0013 identity axis, kept consistent with is_followup (false→1/true→2)
        subject: d.channel === 'email' ? d.subject ?? null : null,
        body: d.body,
        proof_claims: d.proofClaimsUsed ?? [],
        prospect_sources: d.prospectSources ?? [],
        qa_status: qaStatus,
        review_status: reviewStatusFor(qaStatus === 'passed'),
        send_status: 'not_sent',
      });
    for (const d of o.qaPassed) {
      try { await persist(d, 'passed'); } catch (e) { ctx.runLog.push({ phase: 'crm-capture', message: `draft persist failed (${c.companyName}): ${errMsg(e)}`, atIso: new Date().toISOString() }); }
    }
    for (const d of dropClobberedFlagged(o.qaPassed, o.qaFlagged)) {
      try { await persist(d, 'flagged'); } catch (e) { ctx.runLog.push({ phase: 'crm-capture', message: `draft persist failed (${c.companyName}): ${errMsg(e)}`, atIso: new Date().toISOString() }); }
    }
  }

  if (!approved) {
    if (o.lead.contactUuid) {
      try {
        await setContactStatus(c.apolloContactId, 'held', o.holdReason ?? null);
      } catch (e) {
        ctx.runLog.push({ phase: 'crm-capture', message: `held-status write failed (${c.companyName}): ${errMsg(e)}`, atIso: new Date().toISOString() });
      }
    } else {
      // Contact mirror failed in openTickets → no row to record the hold on; surface it, don't lose it.
      ctx.runLog.push({ phase: 'crm-capture', message: `held lead not recorded — contact mirror failed (${c.companyName})`, atIso: new Date().toISOString() });
    }
  }
}

export async function runPipeline(config: Config, opts: PipelineOptions): Promise<MorningBrief> {
  const authMode = assertAgentAuth();
  // Fail fast on a misconfigured run rather than producing subtly wrong behavior downstream.
  const configProblems = validateConfig(config);
  if (configProblems.length > 0) {
    throw new Error(`Refusing to run — invalid config:\n  - ${configProblems.join('\n  - ')}`);
  }

  const mc = defaultModelChoice();
  process.stderr.write(`\nGTM Engine pipeline — Phase ${config.rolloutPhase}${config.rolloutPhase === 'A' ? ' (dry run)' : ''} — trigger: ${opts.triggerSource}\n`);
  process.stderr.write(`Agents: ${mc.model} (effort: ${mc.effort}, auth: ${authMode})\n`);
  process.stderr.write('Live agent calls can take a few minutes; dots (·) show each agent turn.\n\n');

  const nowIso = new Date().toISOString();
  const idempotencyKey = buildIdempotencyKey(nowIso, opts.triggerSource);

  // run_state is required state — if Supabase isn't configured this throws loudly (by design).
  const { id: runId } = await openRunState({ idempotencyKey, triggerSource: opts.triggerSource, phase: config.rolloutPhase });

  const ctx: RunContext = {
    runId,
    idempotencyKey,
    config,
    phaseFlag: config.rolloutPhase,
    triggerSource: opts.triggerSource,
    nowIso,
    learnings: null,
    apolloPlaybook: null,
    meetingTranscripts: null,
    recentMemory: [],
    hookPerformance: [],
    conversionByTier: [],
    creditAccountant: new CreditAccountant(runId, config.apolloRunCreditBudget, config.apolloMonthlyCreditBudget),
    tokens: new TokenAccountant(),
    emailBudgetRemaining: config.emailCapPerRolling7Days,
    runLog: [],
    exhaustionLedger: [],
    qaRescuedCount: 0,
    recentDraftEdits: [],
  };

  const coordinator = new Coordinator(config);
  await coordinator.init();

  // Run the phases; on an unexpected throw past openRunState, mark the run failed before rethrowing
  // so it doesn't sit at status='running' forever. Phases are individually safe()-wrapped, so
  // this is defense-in-depth; the out-of-band watchdog (findStaleOpenRuns) is the primary net for a
  // hard crash that can't self-report.
  try {
    // Total-run backstop: if the whole run overruns maxRunMinutes (a wedged phase the per-phase timeout
    // somehow didn't catch), abort → failRunState → the watchdog alerts, rather than overrunning the cron
    // window indefinitely. Per-phase timeouts (in safe()) are the graceful first line; this is the hard cap.
    const runLimitMs = config.maxRunMinutes * 60_000;
    const reconcileOnly = opts.reconcileOnly === true;
    return runLimitMs > 0
      ? await withTimeout(executePhases(ctx, config, coordinator, reconcileOnly), runLimitMs, `total run exceeded ${config.maxRunMinutes}m`)
      : await executePhases(ctx, config, coordinator, reconcileOnly);
  } catch (e) {
    await failRunState(runId, errMsg(e)).catch(() => {});
    throw e;
  }
}

/**
 * Disposition sweep — surface exhausted-and-elapsed sequences for a fork decision. For each candidate:
 * CAS-flip it to needs_disposition (THE idempotency barrier — markCampaignNeedsDisposition; a reply landing first
 * makes the flip a 0-row no-op so a won sequence is never surfaced); ONLY on a winning flip, compute the
 * deterministic recommendation (recommendDisposition) and post the PM's 3 options + needs-disposition/Urgent on
 * its In Sequence card. Flip-then-post mirrors the codebase's board-surfacing pattern (postFollowupToBoard runs
 * after advanceCampaignTouch): the DB flip is the source of truth, the card post is best-effort, and a lost
 * post is caught by the 7-day auto-Timeout grace (sweepDispositionGrace). Per-candidate isolated. Returns
 * the count of carded sequences surfaced this run (for the brief). An unticketed campaign is still flipped (the
 * grace still bounds it) but can't float a card — logged, not counted. DB + Linear only (no Apollo spend), so it
 * runs on the weekend reconcile pass too. A no-op until a campaign actually exhausts.
 */
export async function sweepDispositions(ctx: RunContext, coordinator: Coordinator, nowIso: string): Promise<number> {
  const candidates = await getCampaignsAwaitingDisposition(nowIso);
  let surfaced = 0;
  for (const cand of candidates) {
    try {
      const flipped = await markCampaignNeedsDisposition(cand.contactId, cand.touchNumber);
      if (flipped === 0) continue; // already surfaced on a prior run, or a reply stopped it first — skip (no comment)
      const rec = recommendDisposition({ tier: cand.tier, reEngageMonths: cand.reEngageMonths }, nowIso);
      if (!cand.linearIssueId) {
        ctx.runLog.push({ phase: 'disposition-sweep', message: `[${cand.contactId}] exhausted → needs_disposition but no Linear card — options not posted (the auto-Timeout grace still bounds it)`, atIso: new Date().toISOString() });
        continue;
      }
      const { heading, body } = formatDispositionComment(rec, { maxTouches: cand.maxTouches, account: cand.account ?? '' });
      await coordinator.surfaceDisposition(cand.linearIssueId, heading, body); // best-effort (coordinator swallows Linear errors → gaps)
      surfaced++;
    } catch (e) {
      ctx.runLog.push({ phase: 'disposition-sweep', message: `[${cand.contactId}] disposition surfacing failed: ${errMsg(e)}`, atIso: new Date().toISOString() });
    }
  }
  if (surfaced) process.stderr.write(`  🔀 ${surfaced} exhausted sequence(s) surfaced for disposition\n`);
  return surfaced;
}

/**
 * The 7-day auto-grace: a sequence surfaced for a fork decision that the operator hasn't acted on within the
 * grace window auto-applies the PM's RECOMMENDATION — Timeout for a warm A/B/C account (never discards it),
 * Close for an untiered one (not warm). The anti-babysit default so exhausted cards never pile up.
 * enactDisposition's CAS (status='needs_disposition') is the idempotency barrier: an operator gesture that
 * resolved it first (approvals cron) makes the grace a 0-row no-op, and vice-versa. Per-campaign isolated; DB +
 * Linear only (no Apollo spend), so it runs on the weekend reconcile pass too. Returns campaigns auto-resolved.
 *
 * GESTURE DURABILITY: the grace and the gesture-enactor run on DIFFERENT crons — reconcileDispositions (which
 * enacts a `disp-*` gesture) runs in the approvals cron, WEEKDAYS ONLY; the grace runs in the nightly run AND the
 * weekend reconcile. So a `disp-close` the operator drops late Friday sits UN-enacted until Monday's approvals —
 * and over the weekend the grace could cross the 7-day line and CAS-flip the card to the RECOMMENDATION (e.g.
 * Timeout) first, silently discarding the operator's explicit choice (the gesture-enactor then finds status !=
 * needs_disposition and no-ops). To make the gesture durable we DEFER the grace on any card that already carries
 * an unconsumed `disp-*` gesture: the operator decided, so the grace must not override them — the next approvals run enacts their actual choice. Board read is best-effort (a listSignals
 * failure → empty set → no card is deferred, so the grace still applies and never blocks the anti-babysit default).
 */
export async function sweepDispositionGrace(ctx: RunContext, coordinator: Coordinator, nowIso: string, graceDays: number): Promise<number> {
  if (graceDays <= 0) return 0;
  const beforeIso = new Date(Date.parse(nowIso) - graceDays * 86_400_000).toISOString();
  const gaps: string[] = [];
  let applied = 0;
  const due = await getCampaignsNeedingGrace(beforeIso);
  if (due.length === 0) return 0;
  // Cards carrying an unconsumed `disp-*` gesture — the operator already decided; defer the grace to the
  // (weekday-only) approvals cron so their explicit choice isn't clobbered by the auto-recommendation.
  const gestured = new Set<string>();
  try {
    for (const issue of await coordinator.listSignals()) {
      if (dispositionGestureFor(issue)) gestured.add(issue.id);
    }
  } catch (e) {
    ctx.runLog.push({ phase: 'disposition-grace', message: `board read failed — grace proceeds without gesture-deferral: ${errMsg(e)}`, atIso: new Date().toISOString() });
  }
  for (const c of due) {
    if (c.linearIssueId && gestured.has(c.linearIssueId)) {
      ctx.runLog.push({ phase: 'disposition-grace', message: `[${c.contactId}] grace deferred — card carries an unconsumed disp-* gesture; the approvals cron will enact the operator's choice`, atIso: new Date().toISOString() });
      continue;
    }
    const rec = recommendDisposition({ tier: c.tier, reEngageMonths: c.reEngageMonths }, nowIso);
    if (rec.disposition === 'multithread') continue; // recommendDisposition never auto-recommends this; defensive
    const enacted = await enactDisposition(
      coordinator,
      { contactId: c.contactId, linearIssueId: c.linearIssueId, kind: rec.disposition, reEngageAtIso: rec.reEngageAtIso, reEngageMonths: rec.reEngageMonths, auto: true },
      gaps,
    );
    if (enacted) {
      applied++;
      // An auto-grace CLOSE is a no-response failure worth learning (untiered/no-fit). Thin (the grace
      // context carries no hooks/role/trigger) but still records the account/tier that earned zero replies. A
      // grace TIMEOUT is a nurture, not a failure → no ledger. Folded into the brief's single append (nightly).
      if (rec.disposition === 'close') {
        ctx.exhaustionLedger.push({ branch: 'close', outcome: 'no_response_untiered_closed', account: c.account, accountTier: c.tier });
      }
    }
  }
  for (const g of gaps) ctx.runLog.push({ phase: 'disposition-grace', message: g, atIso: new Date().toISOString() });
  if (applied) process.stderr.write(`  ⏳ ${applied} exhausted sequence(s) auto-resolved after the ${graceDays}-day grace\n`);
  return applied;
}

/** A lightweight summary for a weekend `--reconcile-only` run (no sourcing, no agent brief) — what intake
 *  picked up off the board. Returned in place of the Morning Brief so run.ts/closeRunState have a sane shape. */
export function reconcileBrief(ctx: RunContext, intakeResult: IntakeResult, awaitingSendCount: number, needsDispositionCount: number): MorningBrief {
  const L: string[] = [];
  L.push(`# Weekend Reconcile — ${ctx.nowIso.slice(0, 10)}  (Phase ${ctx.phaseFlag})`);
  L.push('');
  L.push(`- Sends reconciled: **${intakeResult.sendsReconciled}** · Replies detected: **${intakeResult.repliesDetected}** · Awaiting your send: **${awaitingSendCount}** · Awaiting disposition: **${needsDispositionCount}**`);
  if (ctx.runLog.length) L.push(`- Gaps/notes: ${ctx.runLog.length}`);
  L.push('');
  L.push('_Weekend reconcile only — board pickup of your sends/replies. New leads + the full brief resume Monday._');
  return {
    dateIso: ctx.nowIso,
    runSummary: { qualifiedByTier: { A: 0, B: 0, C: 0, D: 0 }, emailDraftsStaged: 0, linkedinStaged: 0, xStaged: 0, creditsSpent: ctx.creditAccountant.spentThisRun, qaRescuedByRevision: 0, eagerReveal: null, gaps: ctx.runLog.map((g) => `[${g.phase}] ${g.message}`) },
    topOpportunities: [],
    keyInsights: [],
    queuedByChannel: [],
    needsSignOff: {
      emailSendsToApprove: [],
      enrichmentToApprove: [],
      strategyChanges: [],
      followupsAwaitingSend: awaitingSendCount,
      sequencesAwaitingDisposition: needsDispositionCount,
      awaitingEmailReveal: 0,
      autoAdoptedMechanical: [],
      // GTM_PM_REVIEW_QUEUE — the weekend reconcile pass doesn't read the queue (no full brief); 0 here just
      // means the line is omitted (see orchestrator/brief.ts's render), not that the queue is actually empty.
      pmReviewQueueCount: 0,
      pmReviewQueueUnanswered: 0,
    },
    analystNote: '',
    markdown: L.join('\n'),
  };
}

async function executePhases(ctx: RunContext, config: Config, coordinator: Coordinator, reconcileOnly: boolean): Promise<MorningBrief> {
  const runId = ctx.runId;

  const emptyIntake: IntakeResult = {
    learnings: null,
    apolloPlaybook: null,
    meetingTranscripts: null,
    hookPerformance: [],
    conversionByTier: [],
    emailBudgetRemaining: config.emailCapPerRolling7Days,
    signalReport: null,
    intakeTickets: [],
    sendsDetected: 0,
    repliesDetected: 0,
    sendsReconciled: 0,
    recentMemory: [],
    recentDraftEdits: [],
    gaps: [],
  };
  const emptyPool: CandidatePool = { accounts: [], contacts: [], keyInsights: [] };
  const emptyEnrich: EnrichResult = { enriched: [], queuedForApproval: [], creditsSpentTotal: 0 };

  // 0. Board hygiene — age stranded cards to 'Canceled' (label 'stale-trigger') so the board never piles up
  // across runs: the pre-operator WIP columns (Sourced/Qualified/
  // Drafting/QA) past staleWipDays, AND an unreviewed 'Ready for Review' backlog past the longer staleReviewDays.
  // Runs before this run adds work, so it never touches fresh cards. Skipped on a reconcile-only run.
  if (!reconcileOnly) {
    const ago = (days: number) => new Date(Date.parse(ctx.nowIso) - days * 86_400_000).toISOString();
    const staleBeforeIso = config.staleWipDays > 0 ? ago(config.staleWipDays) : undefined;
    const reviewBeforeIso = config.staleReviewDays > 0 ? ago(config.staleReviewDays) : undefined;
    if (staleBeforeIso || reviewBeforeIso) {
      await safe(ctx, 'board-sweep', () => coordinator.sweepStaleWip(staleBeforeIso, reviewBeforeIso), 0);
    }
  }

  // 1. Intake (coordinator passed for the board moves on send/reply detection)
  const intakeResult = await safe(ctx, 'intake', () => intake(ctx, coordinator), emptyIntake);
  ctx.learnings = intakeResult.learnings;
  ctx.apolloPlaybook = intakeResult.apolloPlaybook;
  ctx.meetingTranscripts = intakeResult.meetingTranscripts;
  ctx.recentMemory = intakeResult.recentMemory;
  ctx.hookPerformance = intakeResult.hookPerformance;
  ctx.conversionByTier = intakeResult.conversionByTier;
  ctx.emailBudgetRemaining = intakeResult.emailBudgetRemaining;
  ctx.recentDraftEdits = intakeResult.recentDraftEdits; // Analyst brief input only
  ctx.runLog.push(...intakeResult.gaps);

  // 1b. Awaiting-send sweep — AFTER intake so a send DETECTED this run (which re-anchored its clock to
  // a future date) is already excluded, never falsely flagged. A follow-up staged past the grace with no send
  // gets `awaiting-send` + Urgent so its In Sequence card floats to the top — the only window into a stalled
  // clock. The count feeds the brief ("N awaiting your send"). Best-effort; read failure → 0 (no false brief).
  let awaitingSendCount = 0;
  if (config.awaitingSendGraceHours > 0) {
    const beforeIso = new Date(Date.parse(ctx.nowIso) - config.awaitingSendGraceHours * 3_600_000).toISOString();
    const stalls = await safe(ctx, 'awaiting-send-read', () => getAwaitingSendStalls(beforeIso), []);
    // Count only carded stalls for the brief: the line says they float to the top of In Sequence, which a
    // stall with no Linear ticket can't do (an unticketed campaign is an anomaly — ignition normally follows
    // ticket creation). The sweep still receives every stall and skips the null-ticket ones internally.
    awaitingSendCount = stalls.filter((s) => s.linearIssueId).length;
    await safe(ctx, 'awaiting-send-sweep', () => coordinator.sweepAwaitingSend(stalls), 0);
  }

  // 1c. Exhaustion-disposition sweep — AFTER intake + the awaiting-send sweep, for the same reason: a send
  // detected this run already re-anchored its clock to a FUTURE date (so it's excluded), and a reply already
  // stopped its sequence. A sequence whose final touch was sent and whose cadence has now elapsed with no reply
  // is flipped to needs_disposition and gets the PM's 3 fork options on its In Sequence card (Urgent, top). Spends
  // no Apollo credits, so it runs on the weekend reconcile pass too. A no-op until a campaign exhausts; the
  // operator resolves via a disp-* gesture (approvals cron) or the grace below.
  const needsDispositionCount = await safe(ctx, 'disposition-sweep', () => sweepDispositions(ctx, coordinator, ctx.nowIso), 0);

  // 1d. Disposition grace — a needs_disposition card surfaced > graceDays ago with no gesture auto-applies
  // the PM's recommendation (Timeout for a warm A/B/C, Close for an untiered). enactDisposition's CAS makes this
  // and a same-day approvals-cron gesture mutually exclusive. Runs on the weekend reconcile pass too (the grace is
  // measured in days, so a card can cross it on a weekend). Best-effort; gaps fold into the run log.
  await safe(ctx, 'disposition-grace', () => sweepDispositionGrace(ctx, coordinator, ctx.nowIso, config.dispositionGraceDays), 0);

  // RECONCILE-ONLY short-circuit (weekend cron): the whole point of a weekend run is to pick up the operator's
  // sends/replies onto the board — NOT to source new leads or write a brief (leads + reports run Mon–Fri only). intake (send/reply detection → ignite/stop + board moves) and the awaiting-send sweep have
  // run above; stop here. No sourcing/enrich is reached, so a weekend run spends ZERO Apollo credits. Close the
  // run + return a lightweight reconcile summary in place of the Morning Brief.
  if (reconcileOnly) {
    try {
      await closeRunState(runId, {
        status: ctx.runLog.length ? 'partial' : 'completed',
        qualifiedCount: 0,
        qualifiedByTier: { A: 0, B: 0, C: 0, D: 0 },
        emailDraftsStaged: 0,
        linkedinStaged: 0,
        xStaged: 0,
        creditsSpent: ctx.creditAccountant.spentThisRun,
        errors: [],
        gaps: ctx.runLog.map((g) => `[${g.phase}] ${g.message}`).join('\n'),
      });
    } catch (e) {
      ctx.runLog.push({ phase: 'close', message: errMsg(e), atIso: new Date().toISOString() });
    }
    process.stderr.write(`\nGTM Engine reconcile-only — ${intakeResult.sendsReconciled} send(s) reconciled · ${intakeResult.repliesDetected} repl(y/ies) · ${awaitingSendCount} awaiting-send · ${needsDispositionCount} awaiting-disposition\n`);
    return reconcileBrief(ctx, intakeResult, awaitingSendCount, needsDispositionCount);
  }

  // 2. Source
  const sourcedPool = await safe(ctx, 'source', () => source(ctx, intakeResult), emptyPool);

  // 2.5 CRM-aware dedupe — drop already-engaged/suppressed candidates BEFORE spending qualify turns
  //     (dedupe against Supabase/CRM). Fails CLOSED: if the do-not-contact or suppression lookup fails, no
  //     candidate goes forward this run (safe() logs the failure as a gap), so a do-not-contact or recently
  //     contacted person can never reach drafting because the check could not run.
  const filtered = await safe(ctx, 'crm-filter', () => crmFilter(ctx, sourcedPool), {
    pool: { accounts: [], contacts: [], keyInsights: sourcedPool.keyInsights },
    dropped: 0,
    droppedSuppressed: 0,
    droppedDnc: 0,
    droppedInFlight: 0,
  });
  if (filtered.dropped > 0) {
    ctx.runLog.push({
      phase: 'crm-filter',
      message: `dropped ${filtered.dropped} candidate(s) pre-qualify (${filtered.droppedSuppressed} contacted/suppressed, ${filtered.droppedInFlight} already in-flight, ${filtered.droppedDnc} do-not-contact)`,
      atIso: new Date().toISOString(),
    });
  }
  const pool = filtered.pool;

  // 3. Qualify
  const qualified: QualifiedLead[] = await safe(ctx, 'qualify', () => qualify(ctx, pool), []);

  // 3.4 Timeout re-engage — parked Timeout sequences whose re_engage_at fired are re-qualified on a FRESH
  //     trigger; the pursued ones MERGE into the net-new flow here (so they flow openTickets → Draft → QA → PM →
  //     Ready for Review identically), and the no-trigger / cap / late-win ones are closed inside the phase. Runs
  //     only on the full nightly (past the reconcile short-circuit); spends Apollo (the AE currency check), and is
  //     a no-op until a campaign times out. Degrades to no re-engaged leads on any failure.
  const reEngaged = await safe(ctx, 're-engage', () => reEngagePhase(ctx, coordinator), { pursued: [], accounts: [], reEngaged: 0, closed: 0, skipped: 0 });

  // 3.45 Multi-thread recycle — for each recycle-pending account (an operator disp-multithread, or
  //      an A-tier auto-fire on a no-reply close), source a NEW seat on a FRESH trigger; the pursued siblings MERGE
  //      into the net-new flow here (same openTickets → Draft → QA → PM → Ready for Review path). No-seat/capped
  //      accounts fail closed inside the phase. Runs only on the full nightly (Apollo spend, past the reconcile
  //      short-circuit); a no-op until a campaign exhausts. Degrades to no recycles on any failure.
  const recycled = await safe(ctx, 'recycle', () => recyclePhase(ctx, coordinator), { pursued: [], accounts: [], spawned: 0, degraded: 0, parked: 0 });

  const qualifiedAll = [...qualified, ...reEngaged.pursued, ...recycled.pursued];
  const accountsAll = [...pool.accounts, ...reEngaged.accounts, ...recycled.accounts];

  // 3.5 Open a Linear ticket per qualified lead (idempotent) + mirror the contact early, then
  //     advance the ticket as each later phase finishes (live-incremental). Degrades to the
  //     un-ticketed leads if Linear/Supabase hiccups. (Re-engaged leads reuse their existing card.)
  const leads: QualifiedLead[] = await safe(ctx, 'open-tickets', () => openTickets(ctx, qualifiedAll, coordinator, accountsAll), qualifiedAll);

  // 4. Enrich (gated; Phase A spends nothing) — runs on the FULL leads list (GTM_ACCOUNT_TICKETS: primaries
  //    AND their benched secondaries). enrich() itself decides per mode: the LEGACY path filters benched
  //    leads out of both the spend path and the approval queue (no ticket/draft chain to consume a reveal),
  //    while EAGER mode (GTM_EAGER_REVEAL, Phase C) deliberately includes them — the reveal persists to the
  //    bench contact row, which is what the account ticket and a later multithread/recycle consume.
  const enrichResult = await safe(ctx, 'enrich', () => enrichPhase(ctx, leads), emptyEnrich);

  // 4.5 Reveal visibility — tickets opened at 3.5 (before this phase) still show
  // the masked name/no email even after a successful reveal; post the reveal onto its ticket (+ un-mask the
  // primary's title) right here, mode-agnostic (fires off enrichResult regardless of legacy vs eager reveal).
  // Zero reveals this run ⇒ a no-op (Phase A/B unaffected). Best-effort per ticket — never blocks Draft.
  await safe(ctx, 'post-reveals', () => postRevealsToTickets(coordinator, leads, enrichResult), undefined);

  // 5–6.5 Per-lead pipeline: from here each ticket flows Draft → QA → one-revision → PM
  //        sign-off on its OWN and advances live, up to config.pipelineConcurrency leads at once.
  //        Source/Qualify stayed batch (they need the whole pool); Stage/Brief regroup below.
  // One ticket per company (GTM_ACCOUNT_TICKETS): a benched secondary has NO ticket/draft chain — it
  // was already bench-upserted and posted on its account's ticket by openTickets, so it must never reach
  // draft (an agent call) let alone QA/review/stage. Flag off ⇒ no lead is ever benched, so this filter is a
  // no-op and primaryLeads === leads.
  const primaryLeads = leads.filter((lead) => !lead.benched);
  const outcomes = await mapPool(primaryLeads, ctx.config.pipelineConcurrency, (lead) => runLeadChain(ctx, lead, enrichResult, coordinator));

  const reviewed: ReviewedLead[] = outcomes.map((o) => o.reviewed).filter((r): r is ReviewedLead => r !== null);
  const allPackages: DraftPackage[] = outcomes.flatMap((o) => o.packages);
  const heldAtQa = outcomes
    .map((o) => o.heldAtQa)
    .filter((h): h is { company: string; contact: string; reason: string } => h !== null);

  const approved = reviewed.filter((r) => r.approved);
  const approvedLeads = approved.map((r) => r.lead);
  const heldByPm = reviewed
    .filter((r) => !r.approved)
    .map((r) => ({ company: r.lead.contact.companyName, contact: `${r.lead.contact.firstName} ${r.lead.contact.maskedLastName}`, reason: r.pmReason }));

  // 6.6 CRM-as-record is PER-LEAD: runLeadChain persisted each lead's drafts + held disposition the moment
  //      its chain finished, capping mid-run-death loss at the one in-flight lead. There is no end-of-run
  //      draft batch here.

  // 7. Stage (PM-approved only; code gates; Phase A skips Gmail drafts)
  const stageResult = await safe(ctx, 'stage', () => stagePhase(ctx, { approved, enrich: enrichResult, accounts: pool.accounts }), emptyStage());
  ctx.runLog.push(...stageResult.gaps);
  ctx.runLog.push(...coordinator.gaps);

  // 8. Brief (approved leads only; key insights are run-level, not approval-gated)
  // The awaiting-reveal STOCK (A-tier email-channel, approve_to_enrich, no work_email) — read AFTER stage
  // so leads written this run are counted. Best-effort: a read failure renders 0, never blocks the brief.
  const awaitingEmailRevealCount = await safe(ctx, 'awaiting-reveal-read', () => countAwaitingEmailReveal(), 0);
  const fallbackBrief = (): MorningBrief =>
    assembleMorningBrief({ ctx, leads: approvedLeads, stage: stageResult, enrich: enrichResult, analystNote: '', strategyRecs: [], keyInsights: pool.keyInsights, heldByPm, heldAtQa, awaitingSendCount, needsDispositionCount, rescuedByRevision: ctx.qaRescuedCount, awaitingEmailRevealCount, gaps: ctx.runLog.map((g) => `[${g.phase}] ${g.message}`) });
  const mb = await safe(ctx, 'brief', () => briefPhase(ctx, { leads: approvedLeads, heldByPm, heldAtQa, keyInsights: pool.keyInsights, stage: stageResult, enrich: enrichResult, coordinator, awaitingSendCount, needsDispositionCount, rescuedByRevision: ctx.qaRescuedCount, awaitingEmailRevealCount, gaps: ctx.runLog }), fallbackBrief());

  // Working memory: persist what this run touched so future runs converge away from
  // repeats (read back at intake → fed to the SDR). Best-effort; idempotent upsert on run_id.
  try {
    await upsertRunMemory(runId, {
      accountsTouched: pool.accounts.map((a) => ({ ref: a.ref, company: a.companyName, vertical: a.vertical ?? null, trigger: a.triggerSignal })),
      hooksTried: allPackages.flatMap((p) => p.drafts.map((d) => ({ apolloContactId: p.apolloContactId, hookId: d.hookId, variantId: d.variantId, channel: d.channel }))),
      inFlight: approvedLeads.map((l) => ({ apolloContactId: l.contact.apolloContactId, company: l.contact.companyName, channel: l.assignedChannel, hookId: l.assignedHookId })),
      summary: `${approvedLeads.length} approved · ${pool.accounts.length} accounts touched · ${allPackages.length} drafted`,
    });
  } catch (e) {
    ctx.runLog.push({ phase: 'run-memory', message: errMsg(e), atIso: new Date().toISOString() });
  }

  // Fold any Apollo credit-ledger gaps (write/read failures) into the run log so they surface.
  for (const g of ctx.creditAccountant.takeGaps()) {
    ctx.runLog.push({ phase: 'apollo-credit', message: g, atIso: new Date().toISOString() });
  }

  // Observability: one run_metrics row with the Claude token tally + run facts, for the control-room
  // dashboard. Best-effort — a missing run_metrics table (migration 0017) or a bad row only logs a gap; the run never aborts on it.
  try {
    const tm = ctx.tokens.toMetrics();
    await insertRunMetrics({
      runId,
      runDate: ctx.nowIso.slice(0, 10),
      triggerSource: ctx.triggerSource,
      phase: ctx.phaseFlag,
      startedAtIso: ctx.nowIso,
      finishedAtIso: new Date().toISOString(),
      tokens: tm.totals,
      tokensByPhase: tm.byPhase,
      tokensByAgent: tm.byAgent,
      qualifiedCount: approvedLeads.length,
      qualifiedByTier: stageResult.dashboard.qualifiedByTier,
      apolloCredits: ctx.creditAccountant.spentThisRun,
      gapsCount: ctx.runLog.length,
    });
  } catch (e) {
    ctx.runLog.push({ phase: 'run-metrics', message: errMsg(e), atIso: new Date().toISOString() });
  }

  // Close run_state (best-effort). credits_spent = ALL Apollo spend this run (agent tools + PM enrich,
  // which also routes through the accountant — so spentThisRun already includes enrich; no double-count).
  try {
    await closeRunState(runId, {
      status: ctx.runLog.length ? 'partial' : 'completed',
      qualifiedCount: approvedLeads.length,
      qualifiedByTier: stageResult.dashboard.qualifiedByTier,
      emailDraftsStaged: mb.runSummary.emailDraftsStaged,
      linkedinStaged: mb.runSummary.linkedinStaged,
      xStaged: mb.runSummary.xStaged,
      creditsSpent: ctx.creditAccountant.spentThisRun,
      errors: [],
      gaps: ctx.runLog.map((g) => `[${g.phase}] ${g.message}`).join('\n'),
    });
  } catch (e) {
    ctx.runLog.push({ phase: 'close', message: errMsg(e), atIso: new Date().toISOString() });
  }

  return mb;
}
