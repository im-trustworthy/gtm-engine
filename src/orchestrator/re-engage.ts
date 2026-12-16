// TIMEOUT RE-ENGAGE. A parked (Timeout) sequence whose `re_engage_at` has fired is RE-QUALIFIED on a
// FRESH trigger — never a re-send of the stale one. A fresh current why-now → the campaign resets to a brand-new
// Touch-1 that re-enters the lead pipeline (openTickets → Draft → QA → PM → Ready for Review, the SAME approval
// flow as a net-new lead). No fresh trigger / the ≤2 cap / a late reply / still-in-cooldown → closed or skipped.
// Re-qualification, NOT re-send. Spends Apollo (the AE's currency check) so it runs ONLY on the full nightly
// (past the weekend reconcile short-circuit), and is a no-op until a campaign times out.

import type { RunContext, QualifiedLead, CandidatePool, CandidateAccount, CandidateContact, ExhaustionLedgerEntry } from '../pipeline/types';
import type { Coordinator } from './coordinator';
import { qualifySegment } from '../pipeline/qualify';
import { reEngageAtFromDays } from './disposition';
import { getTimeoutCampaignsDue, reEngageReset, closeReEngageCampaign, deferReEngage, upsertDedupe, setContactStatus, findSuppression, getStrandedReEngageResets, reparkStrandedReEngage, type TimeoutCampaign } from '../integrations/supabase';
import { dedupeKeyFor, gap, errMsg } from '../pipeline/util';

const MAX_RE_ENGAGE = 2; // at most 2 re-engagements per contact; then forced close (no infinite loop)
const TERMINAL_LIFECYCLE = new Set(['replied', 'positive', 'meeting', 'customer']);
/** Self-heal age bound: only resets older than this are even CONSIDERED stranded — a cheap
 *  first filter so an in-flight same-run reset is never scanned. The REAL discriminator is in the reader
 *  (getStrandedReEngageResets): a reset is stranded only if NO touch_number=1 draft row was touched at-or-after
 *  it — a materialized re-engage legitimately sits pre-ignition for DAYS while its staged Touch-1 awaits the
 *  operator's manual send, and must never be re-parked (that would loop reset→re-qualify→reset and burn the
 *  re_engage_count toward a forced close). */
const STRANDED_RESET_GRACE_MS = 86_400_000;

const DIRECTIVE =
  'RE-ENGAGEMENT MODE: every candidate below was sequenced ~1–3 months ago and got NO reply. The ' +
  '`triggerSignal` shown is the STALE trigger that already played out — do NOT reuse it and do NOT re-pitch it. ' +
  'Run ONE deliberate currency check (apollo_news_search / WebSearch) per candidate and PURSUE only if you find a ' +
  'genuinely CURRENT, fresh why-now today: set that fresh trigger as the candidate’s triggerSignal and score on ' +
  'it. If there is no fresh current signal, DISCARD — do NOT manufacture a why-now. This is re-qualification, ' +
  'never a re-send. ';

export interface ReEngageResult {
  /** Re-qualified leads to MERGE into the nightly `qualified` (→ openTickets → runLeadChain → Ready for Review). */
  pursued: QualifiedLead[];
  /** Their accounts (openTickets resolves a lead's accountRef against this list). */
  accounts: CandidateAccount[];
  reEngaged: number;
  closed: number;
  skipped: number;
}

const empty = (): ReEngageResult => ({ pursued: [], accounts: [], reEngaged: 0, closed: 0, skipped: 0 });

/** Rebuild a candidate (account + contact) from a timed-out campaign's stored context. The OLD (stale) trigger
 *  rides on triggerSignal — the re-qualify directive tells the AE NOT to reuse it. accountRef = the contact uuid
 *  (one account per re-engage candidate; openTickets matches the lead's accountRef to this account). */
function toCandidate(tc: TimeoutCampaign): { account: CandidateAccount; contact: CandidateContact } {
  const ref = tc.contactId;
  const parts = (tc.fullName || '').trim().split(/\s+/);
  const firstName = parts[0] || 'there';
  const maskedLastName = parts.slice(1).join(' ');
  const company = tc.account?.companyName ?? '';
  const oldTrigger = tc.account?.triggerSignal ?? '';
  const fit = tc.account?.icpFitRationale ?? '';
  const account: CandidateAccount = {
    ref,
    companyName: company,
    domain: tc.account?.domain ?? undefined,
    vertical: tc.account?.vertical ?? undefined,
    triggerSignal: oldTrigger,
    signalSource: 'apollo',
    icpFitRationale: fit,
  };
  const contact: CandidateContact = {
    apolloContactId: tc.apolloContactId ?? '',
    accountRef: ref,
    companyName: company,
    firstName,
    maskedLastName,
    title: tc.title ?? '',
    linkedinUrl: tc.linkedinUrl ?? undefined, // so dedupeKeyFor reproduces the ORIGINAL suppression key
    hasEmail: true, // they were sequenced — a work email is on file
    triggerSignal: oldTrigger,
    signalSource: 'apollo',
    icpFitRationale: fit,
    segmentKey: 're-engage',
  };
  return { account, contact };
}

/** Close a parked sequence for good (cap hit / no fresh trigger) OR retire a late-win one. CAS-guarded
 *  (closeReEngageCampaign); the board move + suppression dedupe + the exhaustion learning fire only on a winning flip.
 *  `isWin` (the contact already replied/won during the cool-down) skips the dedupe + the Held board move AND the
 *  learning — the win path owns the board, and a win is not a no-response failure. `ledger` (set for the two
 *  no-response closes, omitted for a win) appends ONE exhaustion-ledger entry on the winning CAS — never per-call churn. */
async function closeOne(
  ctx: RunContext,
  coordinator: Coordinator,
  tc: TimeoutCampaign,
  note: string,
  isWin = false,
  ledger?: { branch: ExhaustionLedgerEntry['branch']; outcome: string },
): Promise<boolean> {
  let closed: number;
  try {
    closed = await closeReEngageCampaign(tc.contactId);
  } catch (e) {
    ctx.runLog.push(gap('re-engage', `[${tc.contactId}] close failed: ${errMsg(e)}`));
    return false;
  }
  if (closed === 0) return false; // a concurrent reset/close won the CAS — nothing to do
  // Record the no-response FAILURE (only on the winning flip; never for a win). The angle/role/trigger the
  // AE/SDR/Drafter should learn from are all on the timed-out campaign already (no extra read).
  if (ledger && !isWin) {
    ctx.exhaustionLedger.push({
      branch: ledger.branch,
      outcome: ledger.outcome,
      account: tc.account?.companyName ?? null,
      accountTier: tc.tier,
      contactRole: tc.title,
      angle: tc.hooksUsed,
      triggerType: tc.account?.triggerSignal ?? null,
    });
  }
  if (!isWin) {
    // Re-arm the 30-day suppression so this contact isn't immediately re-sourced as net-new. Best-effort.
    try {
      await upsertDedupe({
        dedupe_key: dedupeKeyFor(toCandidate(tc).contact),
        contact_id: tc.contactId,
        reason: 'contacted_within_30d',
        channel: 'email',
        source_run_id: ctx.runId,
        expires_at: new Date(Date.parse(ctx.nowIso) + ctx.config.suppressionRecentContactDays * 86400_000).toISOString(),
      });
    } catch (e) {
      ctx.runLog.push(gap('re-engage', `[${tc.contactId}] close dedupe write failed: ${errMsg(e)}`));
    }
  }
  if (tc.apolloContactId) {
    try {
      await setContactStatus(tc.apolloContactId, 'held', note);
    } catch (e) {
      ctx.runLog.push(gap('re-engage', `[${tc.contactId}] close status write failed: ${errMsg(e)}`));
    }
  }
  // A no-response close moves the card to Held; a win is already terminal-boarded (Replied) elsewhere.
  if (!isWin && tc.linearIssueId) {
    try {
      await coordinator.transition(tc.linearIssueId, 'Held');
      await coordinator.removeLabel(tc.linearIssueId, 'timeout');
      await coordinator.addLabel(tc.linearIssueId, 'sequence-done');
      await coordinator.postWork(tc.linearIssueId, 'PM — Re-engage closed', note);
    } catch (e) {
      ctx.runLog.push(gap('re-engage', `[${tc.contactId}] close board move failed: ${errMsg(e)}`));
    }
  }
  return true;
}

/**
 * The re-engage phase. Returns the re-qualified leads to merge into the nightly flow + the close/skip
 * counts. Best-effort: a failure on the due-query or the AE call degrades to a gap, never aborts the run.
 */
export async function reEngagePhase(ctx: RunContext, coordinator: Coordinator): Promise<ReEngageResult> {
  // 0. Self-heal — re-park any re-engage reset stranded by a prior crash: flipped to the
  //    active/touch_number=0 pre-ignition state with NO touch_number=1 draft row touched since the reset (the
  //    reader's materialization check — a successfully materialized re-engage sits in the SAME campaign-row state
  //    for days awaiting the operator's manual send and is NOT returned here). Re-parking to timeout with
  //    re_engage_at=now makes it re-enter THIS run's due-query below, so the retry is immediate. Best-effort +
  //    per-row isolated: a failure degrades to a gap and the row heals on a later run (it's not lost). Runs
  //    BEFORE the due-query so the re-parked rows are re-qualified this pass.
  try {
    const beforeIso = new Date(Date.parse(ctx.nowIso) - STRANDED_RESET_GRACE_MS).toISOString();
    const stranded = await getStrandedReEngageResets(beforeIso);
    for (const s of stranded) {
      try {
        const reparked = await reparkStrandedReEngage(s.contactId, ctx.nowIso, s.reEngageCount);
        if (reparked > 0) ctx.runLog.push(gap('re-engage', `[${s.contactId}] stranded re-engage reset re-parked to timeout (re-qualifies this run) — a prior run crashed before materializing its Touch-1`));
      } catch (e) {
        ctx.runLog.push(gap('re-engage', `[${s.contactId}] stranded-reset re-park failed — heals next run: ${errMsg(e)}`));
      }
    }
  } catch (e) {
    ctx.runLog.push(gap('re-engage', `stranded-reset scan failed — proceeding: ${errMsg(e)}`));
  }

  let due: TimeoutCampaign[];
  try {
    due = await getTimeoutCampaignsDue(ctx.nowIso);
  } catch (e) {
    ctx.runLog.push(gap('re-engage', `due-query failed: ${errMsg(e)}`));
    return empty();
  }
  if (due.length === 0) return empty();

  const res = empty();
  const eligible: TimeoutCampaign[] = [];

  // 1. Partition — a late win / the cap / still-in-cooldown are handled WITHOUT spending an AE re-qualify call.
  for (const tc of due) {
    // The contact replied/won during the cool-down. Checked FIRST (before the cap) so a won contact is
    // retired as a WIN — never re-suppressed or moved to Held — even at the re-engage limit. Don't re-pitch; the
    // win path already moved the board.
    if (tc.lifecycleStage && TERMINAL_LIFECYCLE.has(tc.lifecycleStage)) {
      if (await closeOne(ctx, coordinator, tc, `Re-engage skipped — contact is now ${tc.lifecycleStage}; campaign closed.`, true)) res.skipped++;
      continue;
    }
    if (tc.reEngageCount >= MAX_RE_ENGAGE) {
      if (await closeOne(ctx, coordinator, tc, `Re-engage cap reached (${MAX_RE_ENGAGE} attempts) — closed for good.`, false, { branch: 'close', outcome: 'no_response_cap_reached' })) res.closed++;
      continue;
    }
    // A short Timeout can land inside the 30-day contacted window; suppression WINS. Hold (don't close):
    // the row stays parked + re-surfaces next run, self-healing once the window clears. No AE spend.
    let suppressed = false;
    try {
      suppressed = (await findSuppression(dedupeKeyFor(toCandidate(tc).contact))).length > 0;
    } catch (e) {
      ctx.runLog.push(gap('re-engage', `[${tc.contactId}] suppression read failed — proceeding (drafting re-checks): ${errMsg(e)}`));
    }
    if (suppressed) {
      ctx.runLog.push(gap('re-engage', `[${tc.contactId}] still in 30-day cooldown — re-engage held, retries next run`));
      res.skipped++;
      continue;
    }
    eligible.push(tc);
  }

  if (eligible.length === 0) return res;

  // 2. ONE AE re-qualify over all eligible candidates — the directive flags the shown trigger as stale.
  const pool: CandidatePool = {
    accounts: eligible.map((tc) => toCandidate(tc).account),
    contacts: eligible.map((tc) => toCandidate(tc).contact),
    keyInsights: [],
  };
  let scored: QualifiedLead[];
  try {
    scored = await qualifySegment(ctx, pool, { directive: DIRECTIVE });
  } catch (e) {
    ctx.runLog.push(gap('re-engage', `re-qualify failed — all held, retry next run: ${errMsg(e)}`));
    return res;
  }

  // The code (not the agent's word) owns the pursue gate — a fresh CURRENT trigger that clears the threshold.
  const pursued = new Map<string, QualifiedLead>();
  // Also track WHICH candidates the AE actually returned a verdict on (any disposition). A candidate PRESENT here
  // but not pursued was genuinely evaluated (discard/nurture/below-threshold) → close is correct (fail-safe).
  // A candidate ABSENT was OMITTED by the AE (never scored) — defer, don't kill.
  const evaluated = new Set<string>();
  for (const l of scored) {
    if (!l.contact.apolloContactId) continue;
    evaluated.add(l.contact.apolloContactId);
    if (l.disposition === 'pursue' && l.score >= ctx.config.minScoreToPursue) pursued.set(l.contact.apolloContactId, l);
  }

  // 3. Pursue → reset + emit into the nightly flow; genuinely-discarded → close; AE-omitted → defer (recoverable).
  const deferIso = reEngageAtFromDays(ctx.nowIso, ctx.config.suppressionRecentContactDays); // a near-future retry, not a kill
  for (const tc of eligible) {
    const lead = tc.apolloContactId ? pursued.get(tc.apolloContactId) : undefined;
    if (!lead) {
      // OMITTED (the AE returned no verdict for this candidate) → DEFER, not close: it was never judged, so
      // closing it irreversibly would kill a warm account the AE never actually evaluated.
      // Re-park it forward so it re-qualifies on a near-future run. A candidate with no apolloContactId can't be
      // matched to the AE output at all → treat as omitted too. No exhaustion-ledger entry (nothing was decided).
      if (!tc.apolloContactId || !evaluated.has(tc.apolloContactId)) {
        try {
          const deferred = await deferReEngage(tc.contactId, deferIso);
          if (deferred > 0) {
            res.skipped++;
            ctx.runLog.push(gap('re-engage', `[${tc.contactId}] re-qualify returned no verdict (AE omitted it) — deferred to ~${deferIso.slice(0, 10)}, not closed`));
          }
        } catch (e) {
          ctx.runLog.push(gap('re-engage', `[${tc.contactId}] defer-omitted failed — stays parked, retries next run: ${errMsg(e)}`));
        }
        continue;
      }
      // GENUINELY DISCARDED (evaluated, no fresh current trigger) → close for good (the fail-safe).
      if (await closeOne(ctx, coordinator, tc, 'No current trigger found on re-qualify — closed (re-engagement is re-qualification, never a re-send of the stale trigger).', false, { branch: 'timeout_close', outcome: 'no_fresh_trigger' })) res.closed++;
      continue;
    }
    let reset: number;
    try {
      reset = await reEngageReset(tc.contactId, tc.reEngageCount + 1);
    } catch (e) {
      ctx.runLog.push(gap('re-engage', `[${tc.contactId}] reset failed — held, retry next run: ${errMsg(e)}`));
      continue;
    }
    if (reset === 0) continue; // a concurrent run already reset it (CAS) — it's in that run's flow
    // Drop the stale Timeout-parking label as the card heads back into the pipeline (openTickets clears holds).
    if (tc.linearIssueId) {
      try {
        await coordinator.removeLabel(tc.linearIssueId, 'timeout');
      } catch (e) {
        ctx.runLog.push(gap('re-engage', `[${tc.contactId}] timeout-label clear failed (cosmetic): ${errMsg(e)}`));
      }
    }
    // Emit the re-qualified lead with the OLD hooks as the fresh-hook exclusion (so the Drafter picks a NEW
    // angle for the fresh Touch-1), and the fresh trigger carried forward onto its account (openTickets context).
    res.pursued.push({ ...lead, contactUuid: tc.contactId, hooksUsedForContact: tc.hooksUsed });
    res.accounts.push({ ...toCandidate(tc).account, triggerSignal: lead.contact.triggerSignal, icpFitRationale: lead.contact.icpFitRationale });
    res.reEngaged++;
  }

  if (res.reEngaged || res.closed || res.skipped) {
    process.stderr.write(`  ♻️  re-engage: ${res.reEngaged} re-qualified → Ready for Review · ${res.closed} closed · ${res.skipped} skipped\n`);
  }
  return res;
}
