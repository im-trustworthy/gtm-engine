// Approval-signal reader (interaction layer) — on-demand, Phase-A-safe, NO send path.
//
// The operator approves/holds a prospect via ANY of three gestures on its Linear ticket:
//   • move the ticket to the 'Approved' / 'Held' state,
//   • add the `approved` / `hold` label,
//   • comment "approve" / "hold" (or "approve + edits: …").
// This reader NORMALIZES any signal into a consistent board + CRM state (the PM acts as the conductor):
// it records the decision on the contact's drafts lifecycle
// (drafts.review_status / send_status; contact.status), then makes the board agree — moves the ticket
// to the decision state AND applies the matching label, and posts a confirmation comment.
//
// SAFETY: this is deterministic code (no LLM, no agent calls) and writes ONLY to Linear + Supabase.
// Approval sets send_status='approved_to_send' at most — the actual send is always done by the operator, by hand.
// The reader never sends. assertAgentAuth() runs first (resolves and checks the configured auth mode).

import type { Config } from '../config';
import { assertAgentAuth } from '../guardrails/index';
import { Coordinator } from './coordinator';
import {
  getContactByLinearIssueId,
  setApprovalForContact,
  getApprovedEmailDraftsForContact,
  hasDeliveredTouch1Email,
  countApprovedSocialDrafts,
  countUnsentSocialDrafts,
  setDraftGmailDraftId,
  setDraftGmailThreadId,
  setContactRevealedIdentity,
  getContactDossier,
  getApprovedSocialDraftsForContact,
  updateAbLogOutcome,
  advanceLifecycleStage,
  getEmailStagingBudget,
  recordStagedEmail,
  stopCampaign,
  getDispositionContext,
  igniteOrAnchorCampaign,
  getCampaignState,
  markSocialDraftSent,
  stampAbLogSentFromDrafts,
} from '../integrations/supabase';
import { createDraft } from '../integrations/gmail';
import { enrichEmail } from '../integrations/apollo';
import { CreditAccountant } from '../agents/credit-accountant';
import type { TeamIssueSignal, IssueCommentRef } from '../integrations/linear';
import { errMsg, linkedinSearchUrl } from '../pipeline/util';
import { parseDispositionKeyword, timeoutClockForGesture, type DispositionGesture } from './disposition';
import { enactDisposition } from './disposition-enact';
import { AGENT_HEADING, HOLD_CMD, POSITIVE_CMD, MEETING_CMD, LINKEDIN_SENT_CMD, parseApproveCommand } from './gesture';
import { gestureLabelNames } from './attribution';

type Decision = 'approve' | 'hold';

// AGENT_HEADING / parseApproveCommand / HOLD_CMD / POSITIVE_CMD / MEETING_CMD / LINKEDIN_SENT_CMD are
// centralized in ./gesture (the PM Review queue, GTM_PM_REVIEW_QUEUE, needs the SAME set to recognize a
// gesture comment and exclude it from its own "free-text ask" handling — see gesture.ts's isOperatorGesture).
// A comment is one of the AGENTS' OWN ticket posts if it opens with a bold role heading — those must NEVER
// be read as operator commands (e.g. "**PM — APPROVED ✅**" contains "approved" but is not a gesture). An
// operator command must LEAD with the keyword (not merely contain it), so prose that mentions "approve" in
// passing doesn't trigger. An approval is stricter still (parseApproveCommand): the keyword alone, or followed
// by a separator and a note ("approve + edits: …"); "approve once you fix the subject" is not an approval.
// Which authors count is decided before this, by the coordinator (GTM_OPERATOR_LINEAR_USERS).

/** The newest operator command comment on an issue (skips the agents' own posts). */
function commandFromComments(comments: IssueCommentRef[]): { decision: Decision; note: string } | null {
  // Newest-first, total order on ISO-8601 timestamps, so the operator's MOST RECENT gesture wins.
  const newestFirst = [...comments].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  for (const c of newestFirst) {
    const raw = c.body.trim();
    if (AGENT_HEADING.test(raw)) continue; // skip the agents' own posts — matched on the RAW heading
    const body = raw.replace(/^[*_`~\s]+/, ''); // tolerate a bolded/emphasized command ("**approve**")
    const approve = parseApproveCommand(body);
    if (approve) return { decision: 'approve', note: approve.note };
    if (HOLD_CMD.test(body)) return { decision: 'hold', note: stripLeadKeyword(body, HOLD_CMD) };
    // A comment that leads with an approve keyword but is not an approval (a conditional) is not a gesture:
    // keep scanning older comments, as for any other free text.
  }
  return null;
}

/** Remaining text after the leading command keyword (the "+ edits …" remainder), trimmed of separators/emphasis. */
function stripLeadKeyword(body: string, re: RegExp): string {
  return body
    .replace(re, '')
    .replace(/^[\s:+\-–—*_`~]+/, '')
    .replace(/[\s*_`~]+$/, '')
    .trim();
}

// ── Outcome gestures (positive/meeting) — a SEPARATE axis from approve/hold: that gates whether a draft
// goes out; this records what happened AFTER it went out, into ab_log for the learning loop.
// Newest comment wins; else a label. 'meeting' outranks 'positive'. Only the cold-outreach signal comes
// from here — once a positive reply moves to email + calendar, Gmail reconciliation tracks it. ──

/** The net outcome gesture on an issue, or null. Skips the agents' own posts (AGENT_HEADING). */
export function outcomeGestureFor(issue: TeamIssueSignal): 'positive' | 'meeting' | null {
  const newestFirst = [...issue.comments].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  for (const c of newestFirst) {
    const raw = c.body.trim();
    if (AGENT_HEADING.test(raw)) continue;
    const body = raw.replace(/^[*_`~\s]+/, '');
    if (MEETING_CMD.test(body)) return 'meeting';
    if (POSITIVE_CMD.test(body)) return 'positive';
  }
  const labels = gestureLabelNames(issue);
  if (labels.includes('meeting')) return 'meeting';
  if (labels.includes('positive')) return 'positive';
  return null;
}

// ── LinkedIn-send DECLARATION — a fourth, independent axis. A LinkedIn DM leaves NO inbox trace, so
// (unlike an email send, which intake detects) the engine can't observe it. The operator DECLARES the send with
// a `linkedin-sent` gesture; reconcileLinkedinSends reads it to ignite the cadence clock. Newest comment wins;
// else the label. Skips the agents' own posts (AGENT_HEADING). ──

/** Whether the operator has declared a LinkedIn send on this card (newest `linkedin-sent` comment, else the label). */
export function linkedinSentGestureFor(issue: TeamIssueSignal): boolean {
  const newestFirst = [...issue.comments].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  for (const c of newestFirst) {
    const raw = c.body.trim();
    if (AGENT_HEADING.test(raw)) continue;
    const body = raw.replace(/^[*_`~\s]+/, '');
    if (LINKEDIN_SENT_CMD.test(body)) return true;
  }
  return gestureLabelNames(issue).includes('linkedin-sent');
}

// ── Disposition gestures (close/timeout/multi-thread) — a THIRD axis on an exhausted card
// (`needs_disposition`). The operator drops a `disp-close`/`disp-timeout`/`disp-multithread` label (or the keyword
// as a comment, optionally `timeout 90d` to override the AE's window). Newest comment wins; else a label. ──

/**
 * The net disposition gesture on an issue, or null. Comment (most intentional) > label; skips agents' own posts.
 *
 * `sinceIso` (no stale-cycle replay): the CURRENT cycle's surfacing time
 * (campaign_state.updated_at at the needs_disposition flip). When provided, a disp-* COMMENT that predates it is
 * ignored — it answered a PRIOR exhaustion cycle (the card timed-out, re-engaged, and exhausted AGAIN), and must
 * not be replayed as a fresh answer for this cycle. Stale LABELS are handled separately by consumption
 * (surfaceDisposition wipes them at surfacing; enactDisposition clears them on a winning flip), so a disp-* label
 * present at gesture-read time was necessarily added by the operator for THIS cycle. Omit `sinceIso` (the
 * exhaustive-scan callers/tests) to read the newest gesture regardless of cycle.
 */
export function dispositionGestureFor(issue: TeamIssueSignal, sinceIso?: string | null): DispositionGesture | null {
  const newestFirst = [...issue.comments].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  for (const c of newestFirst) {
    if (sinceIso && c.createdAt < sinceIso) continue; // a gesture comment from a PRIOR disposition cycle — never replay it
    const raw = c.body.trim();
    if (AGENT_HEADING.test(raw)) continue;
    const g = parseDispositionKeyword(raw);
    if (g) return g; // the newest gesture comment wins (close OR timeout[+override] OR multi-thread)
  }
  const labels = gestureLabelNames(issue);
  if (labels.includes('disp-close')) return { kind: 'close' };
  if (labels.includes('disp-multithread')) return { kind: 'multithread' };
  if (labels.includes('disp-timeout')) return { kind: 'timeout' }; // a label can't carry an override → default window
  return null;
}

export interface IssueDecision {
  decision: Decision;
  via: 'comment' | 'state' | 'label';
  note: string;
}

/**
 * Resolve an issue's net operator decision (comment is the most-intentional signal; else board state/label).
 *
 * `operatorsListed` (GTM_OPERATOR_LINEAR_USERS is set): the coordinator has already dropped other people's
 * comments, marked any `approved` label no listed operator added (gestureLabelNames skips it), and recorded on
 * a card in Approved whether an operator moved it there (`approvedMove`). A move counts only when that record
 * says so; otherwise an approval that only the column shows comes back as `unattributedApprove` with the
 * reason, and the caller reports it and does nothing. A hold from the board still counts, whoever set it
 * (holding is the safe direction). Exported for testing.
 */
export function decisionFor(issue: TeamIssueSignal, operatorsListed = false): IssueDecision | { conflict: true } | { unattributedApprove: true; reason: string } | null {
  const cmd = commandFromComments(issue.comments);
  if (cmd) return { decision: cmd.decision, via: 'comment', note: cmd.note };

  const labelNames = gestureLabelNames(issue);
  const labelApprove = labelNames.includes('approved');
  const inApproved = issue.stateName === 'Approved';
  // Under the allowlist the column counts only when the coordinator checked who moved the card there.
  const stateApprove = inApproved && (!operatorsListed || issue.approvedMove?.attributed === true);
  const boardApprove = inApproved || labelApprove;
  const boardHold = issue.stateName === 'Held' || labelNames.includes('hold');
  if (boardApprove && boardHold) return { conflict: true }; // contradictory board, no comment to break the tie
  if (boardApprove) {
    if (!stateApprove && !labelApprove) {
      return { unattributedApprove: true, reason: issue.approvedMove?.reason ?? 'who moved it there was not checked' };
    }
    return { decision: 'approve', via: stateApprove ? 'state' : 'label', note: '' };
  }
  if (boardHold) return { decision: 'hold', via: issue.stateName === 'Held' ? 'state' : 'label', note: '' };
  return null;
}

export interface ApprovalOutcome {
  identifier: string;
  title: string;
  decision: Decision;
  via: string;
  draftsAffected: number;
  note: string;
}

/** An outcome gesture recorded into ab_log this run. credited = rows upgraded (0 = already
 *  recorded on a prior run, or no staged touch to credit). */
export interface OutcomeRecord {
  identifier: string;
  title: string;
  outcome: 'positive' | 'meeting';
  credited: number;
}

/** A LinkedIn send the operator declared this run — for the approvals summary. `ignited` = a NEW (or
 *  re-engaged) LinkedIn campaign's clock was started; a re-seen persistent label is a no-op (not recorded). */
export interface LinkedinSendRecord {
  identifier: string;
  title: string;
  ignited: boolean;
}

export interface ApprovalSummary {
  processed: ApprovalOutcome[];
  outcomes: OutcomeRecord[];
  dispositions: DispositionRecord[];
  linkedinSends: LinkedinSendRecord[];
  conflicts: string[];
  gaps: string[];
  markdown: string;
}

type ApprovedContact = NonNullable<Awaited<ReturnType<typeof getContactByLinearIssueId>>>;

/**
 * Outcome reconciliation pass: record positive/meeting gestures into ab_log, attributed to each
 * contact's most-recent touch (monotonic upgrade — see updateAbLogOutcome). Independent of approve/hold,
 * and idempotent across nightly runs (a persistent label re-credits nothing once the touch is at/above
 * the outcome). Best-effort: a failure on one ticket logs a gap and the pass continues.
 */
async function reconcileOutcomeGestures(issues: TeamIssueSignal[], gaps: string[]): Promise<OutcomeRecord[]> {
  const out: OutcomeRecord[] = [];
  for (const issue of issues) {
    const outcome = outcomeGestureFor(issue);
    if (!outcome) continue;
    try {
      const contact = await getContactByLinearIssueId(issue.id);
      if (!contact) continue; // non-prospect ticket (brief/intake/request) — no contact to attribute to
      const credited = await updateAbLogOutcome(contact.id, outcome, undefined, { mostRecentOnly: true });
      // Advance the contact-level CRM lifecycle to match (positive/meeting are funnel stages too). Monotonic
      // + best-effort: a failure here doesn't drop the ab_log credit or the outcome record below.
      try {
        await advanceLifecycleStage(contact.id, outcome);
      } catch (e) {
        gaps.push(`[${issue.identifier}] lifecycle advance failed: ${errMsg(e)}`);
      }
      out.push({ identifier: issue.identifier, title: issue.title, outcome, credited });
      if (credited > 0) process.stderr.write(`  📈 ${issue.identifier} outcome → ${outcome} (credited ${credited} touch)\n`);
    } catch (e) {
      gaps.push(`[${issue.identifier}] outcome reconciliation failed: ${errMsg(e)}`);
    }
  }
  return out;
}

/** A disposition gesture enacted this run — for the approvals summary. */
export interface DispositionRecord {
  identifier: string;
  title: string;
  kind: 'close' | 'timeout' | 'multithread';
}

/**
 * Disposition reconciliation pass — a SEPARATE axis from approve/hold + outcome: enact the
 * operator's `disp-close`/`disp-timeout[ Nd]`/`disp-multithread` gesture on an exhausted card. Only a campaign
 * still in `needs_disposition` is acted on (enactDisposition's CAS enforces it), so a re-seen gesture or a card the
 * 7-day grace already resolved is a no-op. For a Timeout, the window is the override (`timeout 90d`) → else the
 * AE's stored months → else the tier default. Multi-thread retires the old card to `multithread_spawned` here; the
 * recycle phase sources the sibling. Best-effort per issue: a failure logs a gap, pass continues.
 *
 * Each ENACTED issue id is added to `handledIssueIds` so the approve/hold loop skips it this run: the gesture
 * moved the card to Held/Timeout in Linear, but that loop iterates the STALE in-memory issue (still 'In Sequence'),
 * and a coexisting `hold` would otherwise yank the card back out of the Timeout parking lot (board/DB divergence).
 */
export async function reconcileDispositions(
  issues: TeamIssueSignal[],
  coordinator: Coordinator,
  nowIso: string,
  gaps: string[],
  handledIssueIds: Set<string>,
): Promise<DispositionRecord[]> {
  const out: DispositionRecord[] = [];
  for (const issue of issues) {
    // Cheap pre-filter: any disp-* gesture at all (a stale one included). The cycle-anchored re-read below decides.
    if (!dispositionGestureFor(issue)) continue;
    try {
      const contact = await getContactByLinearIssueId(issue.id);
      if (!contact) continue; // non-prospect ticket (brief/intake/request) — no campaign to dispose
      const ctx = await getDispositionContext(contact.id);
      if (!ctx || ctx.status !== 'needs_disposition') continue; // not a surfaced-and-undecided sequence — ignore
      // Re-read the gesture ANCHORED to this cycle's surfacing time: a disp-* comment from a PRIOR exhaustion cycle
      // (the card timed-out → re-engaged → exhausted again) is not a fresh answer and must not replay.
      const g = dispositionGestureFor(issue, ctx.surfacedAtIso);
      if (!g) continue; // the only gesture present predates this cycle — ignore it (a stale-cycle comment)
      const clock = g.kind === 'timeout' ? timeoutClockForGesture({ overrideDays: g.overrideDays, storedMonths: ctx.reEngageMonths, tier: ctx.tier }, nowIso) : null;
      const enacted = await enactDisposition(coordinator, { contactId: ctx.contactId, linearIssueId: ctx.linearIssueId ?? issue.id, kind: g.kind, reEngageAtIso: clock?.reEngageAtIso ?? null, reEngageMonths: clock?.reEngageMonths ?? null, account: ctx.account }, gaps);
      if (enacted) {
        handledIssueIds.add(issue.id); // the approve/hold loop must not also act on this card this run
        out.push({ identifier: issue.identifier, title: issue.title, kind: g.kind });
        process.stderr.write(`  🔀 ${issue.identifier} disposition → ${g.kind}${clock ? ` (re-engage ~${clock.reEngageAtIso.slice(0, 10)})` : ''}\n`);
      }
    } catch (e) {
      gaps.push(`[${issue.identifier}] disposition reconciliation failed: ${errMsg(e)}`);
    }
  }
  return out;
}

// Medium priority — a live but action-less In Sequence card (sent, waiting out the cadence gap) sits in
// the MIDDLE of the column; a due follow-up later bumps it to Urgent. Mirrors intake.ts's PRIORITY_MEDIUM.
const PRIORITY_MEDIUM = 3;

/**
 * LinkedIn ignition pass — the social analogue of intake's email send-reconciler, but driven by an
 * operator DECLARATION (`linkedin-sent`) because a LinkedIn DM leaves no inbox trace to detect. For each card
 * carrying the gesture, ignite the cadence clock on a LinkedIn campaign and move the card Staged→In Sequence.
 * Runs after reconcileDispositions, reusing the already-loaded board signals. A SEPARATE axis from approve/hold
 * (a card here was already approved + staged); the approve/hold loop's Staged/In-Sequence skip-guard leaves it be.
 *
 * IDEMPOTENCY (the crux): the gesture LABEL persists across nightly runs and carries NO fixed send timestamp,
 * so igniting with now() each run would re-anchor the clock forward forever — the campaign would never come due.
 * Ignition is therefore INSERT-ONCE, guarded on getCampaignState: a contact already in a campaign (touch_number
 * > 0) is skipped (no re-anchor); only a fresh contact (no row) OR a re-engaged reset (touch_number === 0,
 * which igniteOrAnchorCampaign re-ignites to Touch-1) is ignited. PREPARED gate (mirrors intake's isPreparedTouch):
 * the card ignites only if the pipeline actually staged a social draft for it — markSocialDraftSent flips the
 * staged Touch-1 to 'sent' (flip > 0), else an approved social draft must remain — so a stray gesture on a
 * non-prepared card never spuriously starts a sequence. Best-effort per issue: a failure logs a gap, pass continues.
 */
export async function reconcileLinkedinSends(
  issues: TeamIssueSignal[],
  coordinator: Coordinator,
  config: Config,
  gaps: string[],
  handledIssueIds: Set<string>,
): Promise<LinkedinSendRecord[]> {
  const CHANNEL = 'linkedin' as const; // the only social send-declaration gesture
  // The board states a `linkedin-sent` ignition will normalize to In Sequence (+ Medium + the "started" post).
  // 'Staged'/'Approved' = the designed pre-send flow; 'In Sequence' = the operator's usual workflow (they move a
  // liked card Ready-for-Review → In Sequence + tag, so it's already here — transition is then a no-op, but we
  // still want the confirmation post + priority). A gesture on a card sitting ELSEWHERE (Replied / Held / Timeout)
  // still IGNITES the campaign but must NOT clobber that column — the move is gap-logged instead.
  const MOVABLE_STATES = new Set(['Staged', 'Approved', 'In Sequence']);
  const out: LinkedinSendRecord[] = [];
  const nowIso = new Date().toISOString();
  for (const issue of issues) {
    if (handledIssueIds.has(issue.id)) continue; // a disposition was enacted on this card this run — defer to it
    if (!linkedinSentGestureFor(issue)) continue;
    try {
      const contact = await getContactByLinearIssueId(issue.id);
      if (!contact) continue; // non-prospect ticket (brief/intake/request) — nothing to ignite

      // INSERT-ONCE guard: an existing campaign at touch_number > 0 was already ignited on a prior run — do NOT
      // re-anchor on the persistent label (that would push the clock forward every night). Allow only a fresh
      // contact (no campaign row) or a re-engaged reset (touch_number === 0).
      let existing: Awaited<ReturnType<typeof getCampaignState>>;
      try {
        existing = await getCampaignState(contact.id);
      } catch (e) {
        gaps.push(`[${issue.identifier}] LinkedIn state read failed: ${errMsg(e)}`);
        continue;
      }
      if (existing && existing.touchNumber > 0) continue; // already ignited — the persistent label is a no-op

      // PREPARED gate (channel-scoped): the card ignites only if the pipeline produced a LinkedIn draft for it
      // (send_status not_sent OR approved_to_send). The `linkedin-sent` gesture IS the operator's approve+send,
      // so — unlike email — we do NOT require an approved_to_send draft: the usual workflow moves a card
      // Ready-for-Review → In Sequence + tag without ever approving it. A stray gesture on a non-outreach card
      // (no LinkedIn draft) or an X-only contact still counts 0 → never ignites.
      const prepared = (await countUnsentSocialDrafts(contact.id, CHANNEL)) > 0;
      if (!prepared) continue;

      // ORDER (idempotency): ignite FIRST (insert-once + 23505-safe), THEN flip the draft to 'sent' on success.
      // The reverse (flip-then-ignite) would STRAND the lead if ignition threw: the flip is irreversible, so the
      // next run's prepared gate (no approved draft left) + insert-once miss (no row) would never retry.
      let ignited = false;
      let cadenceDays = config.cadenceDays;
      try {
        ({ ignited, cadenceDays } = await igniteOrAnchorCampaign({
          contactId: contact.id,
          sentAt: nowIso,
          cadenceDays: config.cadenceDays,
          maxTouches: config.followupMaxTouches,
          gmailThreadId: null, // LinkedIn has no Gmail thread
          channel: CHANNEL,
        }));
      } catch (e) {
        gaps.push(`[${issue.identifier}] LinkedIn ignition failed: ${errMsg(e)}`);
        continue;
      }

      if (ignited) {
        // Flip the staged LinkedIn Touch-1 to 'sent' (now that the campaign exists). Best-effort: a failed flip
        // leaves the draft approved_to_send, which the next run safely re-flips (the campaign is already live, so
        // the insert-once guard skips a second ignite). Idempotent — a re-seen send re-flips nothing.
        try {
          await markSocialDraftSent(contact.id, CHANNEL, nowIso);
          // 0022 sent axis — mirror the flip onto ab_log.sent_at (the social send is DECLARED via the
          // `linkedin-sent` gesture; this is the only send-detection point for the channel). Best-effort +
          // isolated: a missed stamp only understates total_sent, never unwinds the flip/ignition above.
          try {
            await stampAbLogSentFromDrafts(contact.id, CHANNEL);
          } catch (e) {
            gaps.push(`[${issue.identifier}] ab_log sent_at stamp failed (LinkedIn; total_sent may under-count): ${errMsg(e)}`);
          }
        } catch (e) {
          gaps.push(`[${issue.identifier}] LinkedIn draft flip failed (draft stays approved; re-flips next run): ${errMsg(e)}`);
        }
        // CRM funnel (monotonic): a touch went out → advance to 'sent'. Best-effort.
        try {
          await advanceLifecycleStage(contact.id, 'sent');
        } catch (e) {
          gaps.push(`[${issue.identifier}] lifecycle advance (LinkedIn) failed: ${errMsg(e)}`);
        }
        // Board move Staged/Approved→In Sequence (the sequence started), drop to Medium (waiting out the cadence),
        // post the start. Best-effort + ISOLATED: a Linear failure never unwinds the ignition above.
        try {
          if (MOVABLE_STATES.has(issue.stateName)) {
            const dueIso = new Date(Date.parse(nowIso) + cadenceDays * 86400_000).toISOString();
            await coordinator.transition(issue.id, 'In Sequence');
            await coordinator.setPriority(issue.id, PRIORITY_MEDIUM);
            await coordinator.postWork(
              issue.id,
              'PM — LinkedIn sequence started',
              `LinkedIn Touch 1 sent ${nowIso.slice(0, 10)} (you declared it) · next: Touch 2 ~${dueIso.slice(0, 10)} (cadence ${cadenceDays}d). I'll post each follow-up's copy on this card when it's due — send it by hand on LinkedIn.`,
            );
          } else {
            // Unusual column for a fresh ignition — keep the campaign but leave the card where it is.
            gaps.push(`[${issue.identifier}] LinkedIn ignited but card is in '${issue.stateName}' (not Staged/Approved) — left in place`);
          }
        } catch (e) {
          gaps.push(`[${issue.identifier}] board move (LinkedIn) failed: ${errMsg(e)}`);
        }
        process.stderr.write(`  💼 ${issue.identifier} LinkedIn sequence started\n`);
      }
      out.push({ identifier: issue.identifier, title: issue.title, ignited });
    } catch (e) {
      gaps.push(`[${issue.identifier}] LinkedIn reconciliation failed: ${errMsg(e)}`);
    }
  }
  return out;
}

/**
 * Resolve the recipient email for an approved contact. Prefer the already-revealed work_email
 * (no spend). Only in Phase C may a MISSING email be revealed on demand via the metered Apollo People
 * Match (reserve → confirm/release, the enrich.ts pattern), then persisted for reuse. Phase B never
 * spends — a missing email logs a gap and the draft is skipped (the rollout ladder: B = drafts on,
 * C = enrichment on). Returns null when no address can be used; pushes any gaps onto `gaps`.
 */
export async function resolveRecipientEmail(
  contact: ApprovedContact,
  config: Config,
  accountant: CreditAccountant,
  gaps: string[],
): Promise<string | null> {
  // Known-dead address (migration 0021): a delivery bounce marked this contact's work_email invalid.
  // Refuse to stage to it — and don't burn a Phase-C credit re-revealing the same dead address from the
  // same Apollo record. The gap tells the operator what they can do: close the lead with `hold`.
  if (contact.emailBouncedAt) {
    gaps.push(`work_email bounced on ${contact.emailBouncedAt.slice(0, 10)} — staging held for this contact (close the lead with a "hold" comment)`);
    return null;
  }
  if (contact.workEmail) return contact.workEmail;
  if (config.rolloutPhase !== 'C') {
    gaps.push(`no revealed work_email — Gmail draft skipped (on-demand reveal is Phase C; phase=${config.rolloutPhase})`);
    return null;
  }
  if (!contact.apolloContactId) {
    gaps.push('no work_email and no Apollo id — cannot reveal email');
    return null;
  }
  const perEmail = config.enrichmentCostPerEmailCredit;
  const chk = await accountant.reserve(perEmail);
  if (!chk.allowed) {
    gaps.push(`email reveal denied — ${chk.reason}`);
    return null;
  }
  try {
    const r = await enrichEmail(contact.apolloContactId);
    // Mirror the enrich.ts contract exactly: enrichEmail returns creditsSpent = email ? 1 : 0, and reserve
    // ↔ confirm/release must balance the same `perEmail` (confirming a different amount would leak inflight).
    if (r.email && r.creditsSpent > 0) {
      // The Apollo credit is ALREADY spent here, so we MUST confirm (record real spend; releasing would
      // under-count the monthly ledger and loosen the cap). work_email is then persisted best-effort as the
      // primary re-charge guard; we still return the email even if that write fails, because the draft will
      // get a gmail_draft_id (stageApprovedDraftsToGmail), and that id makes the next run skip re-reveal —
      // returning null instead would waste the spent credit AND guarantee a re-charge. Do not "fix" this to
      // release/return-null on persist failure.
      await accountant.confirm(perEmail, 'people/match'); // writes the ledger, counts spend
      try {
        // Persist the work_email AND un-mask the real full_name from the same match — see
        // setContactRevealedIdentity. Best-effort: even if it fails, return the email (the gmail_draft_id guards re-reveal).
        await setContactRevealedIdentity(contact.id, { workEmail: r.email, fullName: r.fullName });
      } catch (e) {
        gaps.push(`work_email persist failed (Gmail draft still staged; gmail_draft_id guards re-reveal): ${errMsg(e)}`);
      }
      return r.email;
    }
    accountant.release(perEmail); // no match → Apollo charges 0
    gaps.push('email reveal returned no match');
    return null;
  } catch (e) {
    accountant.release(perEmail); // failed call → no spend
    gaps.push(`email reveal failed: ${errMsg(e)}`);
    return null;
  }
}

/**
 * Phase B/C — stage each of a contact's approved_to_send email drafts as a Gmail DRAFT. NEVER
 * sends (gmail.ts has no send path; the scope is gmail.modify). Idempotent: a draft that already carries
 * a gmail_draft_id is skipped, so a re-run or a Phase flip won't create duplicate Gmail drafts. The draft
 * stays 'approved_to_send' — the Gmail draft is staged for the operator to send by hand. Failures (incl.
 * GoogleNotConfigured) degrade to gaps; the approval record is untouched. Returns the count newly staged.
 *
 * The rolling-7d email cap binds HERE, the one point where an email actually lands in
 * the operator's mailbox: each staged draft is debited to sent_emails (recordStagedEmail), and a fresh
 * getRollingEmailCount(7) hard-gates staging so the day's caps can't be blown. Over-cap drafts are HELD
 * (staged=false ⇒ the lead stays in 'Approved' and retries when the window frees), never dropped.
 */
export async function stageApprovedDraftsToGmail(
  contact: ApprovedContact,
  config: Config,
  accountant: CreditAccountant,
): Promise<{ created: number; staged: boolean; noEmailDrafts: boolean; alternates: Array<{ variantId: string | null; subject: string | null; body: string }>; gaps: string[] }> {
  const gaps: string[] = [];
  let created = 0;

  // DUPLICATE-TOUCH-1 BACKSTOP (campaign_state axis): a contact already IN a live sequence (touch_number > 0
  // = a real Touch-1 was sent + detected) must never get a second Touch-1 minted here. This function only ever
  // stages the approval-time Touch-1 A/B pair — follow-ups go through the scheduler — so any draft it would
  // stage for an already-ignited contact is a duplicate cold open. Complements the drafts-axis
  // hasDeliveredTouch1Email guard below: THIS one also catches a re-sourced contact with brand-new draft rows
  // and a social-ignited campaign (linkedin-sent, no email draft anywhere), which no drafts-table check can
  // see. getCampaignState is null for a fresh contact (campaigns ignite on the operator's real SEND, after
  // staging) and touch_number === 0 for a re-engaged reset, so neither legit first-staging is blocked.
  // Fail CLOSED on a read error (skip + retry next run, like the cap gate) — a transient blip must not risk
  // a duplicate. The card stays in 'Approved' with an actionable gap.
  let existingCampaign: Awaited<ReturnType<typeof getCampaignState>>;
  try {
    existingCampaign = await getCampaignState(contact.id);
  } catch (e) {
    return { created, staged: false, noEmailDrafts: false, alternates: [], gaps: [`campaign-state read failed — staging held (fail-closed): ${errMsg(e)}`] };
  }
  if (existingCampaign && existingCampaign.touchNumber > 0) {
    gaps.push(`already in sequence (campaign touch ${existingCampaign.touchNumber}, status ${existingCampaign.status}) — Touch-1 staging skipped as a duplicate; cancel this card if it's a re-source`);
    return { created, staged: false, noEmailDrafts: false, alternates: [], gaps };
  }
  // A campaign row at touch_number === 0 is a re-engage RESET awaiting its fresh Touch-1: any
  // staged/sent Touch-1 draft rows on this contact belong to the PREVIOUS cycle, so the drafts-axis
  // delivered check below must not read them as "this Touch-1 already went out" — that would strand
  // every re-engagement at staging, permanently (nothing re-queues a suppressed re-engage Touch-1).
  const reEngageReset = existingCampaign?.touchNumber === 0;

  let drafts: Awaited<ReturnType<typeof getApprovedEmailDraftsForContact>>;
  try {
    drafts = await getApprovedEmailDraftsForContact(contact.id);
  } catch (e) {
    // Fetch failed — state unknown. noEmailDrafts stays false so the caller does NOT treat it as social-only.
    return { created, staged: false, noEmailDrafts: false, alternates: [], gaps: [`approved-draft fetch failed: ${errMsg(e)}`] };
  }
  // ONE email draft per contact in the operator's Gmail box. The Drafter writes 2 A/B Touch-1
  // variants (different subject + hook), but the same person must NEVER get both as separate Gmail drafts.
  // Stage a single PRIMARY (the lowest variant_id — deterministic + stable across reruns); the rest are
  // `alternates` the caller surfaces on the card so the operator can swap. If a draft is ALREADY staged (a
  // prior run, or a pre-existing pair), the others stay alternates — never add a second. (At approval-time
  // this set is the Touch-1 A/B pair; follow-ups are single-variant + staged via the scheduler, not here.)
  const alreadyStaged = drafts.filter((d) => d.gmailDraftId);
  // The primary A/B variant may have ALREADY reached the mailbox via a path this approved_to_send set can't
  // see: once it's SENT it drops out of `drafts` entirely (send_status flips off 'approved_to_send'), so the
  // in-set `alreadyStaged` check goes blank and a leftover variant-B would look stageable. Ask the DB directly
  // whether this contact's Touch-1 email is already staged-or-sent; if so, stage NOTHING (alternates only) so
  // a stray approve can never mint a SECOND Touch-1 to someone already contacted. Fail CLOSED on error.
  // Skipped on a re-engage reset (see reEngageReset above): the delivered rows are the previous cycle's.
  let touch1Delivered = false;
  if (!reEngageReset) {
    try {
      touch1Delivered = await hasDeliveredTouch1Email(contact.id);
    } catch (e) {
      return { created, staged: false, noEmailDrafts: false, alternates: [], gaps: [`delivered-Touch-1 check failed — staging held (fail-closed): ${errMsg(e)}`] };
    }
  }
  // Stable order: variant_id, then id as a tiebreaker (so the SAME primary is chosen every run even when
  // variant_id is absent/equal — though the alreadyStaged guard below is what actually prevents a 2nd draft).
  const unstaged = drafts
    .filter((d) => !d.gmailDraftId)
    .sort((a, b) => (a.variantId ?? '').localeCompare(b.variantId ?? '') || a.id.localeCompare(b.id));
  // Primary = the lowest-variant_id unstaged draft THAT HAS A SUBJECT (a subjectless variant must not strand
  // the lead — its subject-bearing sibling stages instead; only if none have one do we fall back + hold).
  // Suppressed when the Touch-1 email is already in the mailbox (in-set alreadyStaged OR the sent/staged
  // sibling caught above) — the single-email-per-contact invariant, robust to the sent-sibling case.
  const primary = alreadyStaged.length > 0 || touch1Delivered ? undefined : (unstaged.find((d) => d.subject) ?? unstaged[0]);
  const alternates = unstaged.filter((d) => d.id !== primary?.id).map((d) => ({ variantId: d.variantId, subject: d.subject, body: d.body }));
  const pending = primary ? [primary] : [];
  // `staged` = this contact has its single email draft in Gmail (gates the email→'Staged' move). `noEmailDrafts`
  // = zero email drafts — the caller's signal to consider the SOCIAL-only path (Staged with no Gmail step).
  if (pending.length === 0) return { created, staged: alreadyStaged.length > 0 || touch1Delivered, noEmailDrafts: drafts.length === 0, alternates, gaps };

  // Hard pre-stage cap gate (the rolling 7-day cap and the per-day sub-cap). The staged/sent ledger IS the
  // budget: the SMALLER of the rolling-7d headroom and the calendar-day per-day headroom (getEmailStagingBudget). Read
  // FRESH each call: recordStagedEmail below writes per-draft immediately (not an end-of-run batch), so an
  // earlier contact staged in this same run already counts here.
  // Fail CLOSED — a transient cap-read error holds staging rather than risk blowing a cap. Checked BEFORE
  // resolveRecipientEmail so a Phase-C reveal never spends an Apollo credit on a draft the cap can't stage.
  let budget: number;
  try {
    budget = await getEmailStagingBudget(config.emailCapPerRolling7Days, config.emailDraftsPerDayMax, config.emailStagingCapEnabled);
  } catch (e) {
    return { created, staged: false, noEmailDrafts: false, alternates, gaps: [`email cap read failed — staging held (fail-closed): ${errMsg(e)}`] };
  }
  if (budget <= 0) {
    gaps.push(`email staging cap reached (≤${config.emailCapPerRolling7Days}/7d, ≤${config.emailDraftsPerDayMax}/day) — ${pending.length} draft(s) held for a later run`);
    return { created, staged: false, noEmailDrafts: false, alternates, gaps };
  }

  const to = await resolveRecipientEmail(contact, config, accountant, gaps);
  if (!to) return { created, staged: false, noEmailDrafts: false, alternates, gaps };

  for (const d of pending) {
    // Stop at the cap: a partial stage leaves staged=false (created !== pending.length) so the lead waits
    // in 'Approved' and finishes next run when the rolling window has freed slots (7d OR per-day).
    if (created >= budget) {
      gaps.push(`email staging cap reached (≤${config.emailCapPerRolling7Days}/7d, ≤${config.emailDraftsPerDayMax}/day) — ${pending.length - created} more draft(s) held for a later run`);
      break;
    }
    if (!d.subject) {
      gaps.push(`draft ${d.id} has no subject — Gmail draft skipped`);
      continue;
    }
    try {
      const { gmailDraftId, gmailThreadId } = await createDraft({ to, subject: d.subject, body: d.body });
      // CRITICAL first: record the gmail_draft_id (the idempotency key the next run skips on) so the just-
      // created Gmail draft can never be orphaned/duplicated. This touches only the long-applied column.
      await setDraftGmailDraftId(d.id, gmailDraftId);
      created++;
      // Debit the cap immediately (per-lead persistence). gmail_draft_id UNIQUE ⇒ recordStagedEmail swallows
      // a rerun's 23505. Best-effort: a ledger-write failure logs a gap but does NOT unwind the staged draft
      // (the Gmail draft already exists and won't be re-created next run — under-counting the cap by one is
      // the safe-direction error; an over-count would be the dangerous one).
      try {
        await recordStagedEmail({ contact_id: contact.id, gmail_draft_id: gmailDraftId, subject: d.subject, variant_id: d.variantId ?? null, status: 'staged' });
      } catch (e) {
        gaps.push(`cap ledger write failed (draft ${d.id} staged — cap may under-count): ${errMsg(e)}`);
      }
      // Persist the thread id for stop-on-reply matching. BEST-EFFORT and isolated: the draft is
      // already fully staged + cap-debited above, so a failure here (e.g. the 0012 column not yet applied
      // during a deploy gap) only degrades reply matching to email — it never orphans the draft.
      if (gmailThreadId) {
        try {
          await setDraftGmailThreadId(d.id, gmailThreadId);
        } catch (e) {
          gaps.push(`thread-id persist failed (draft ${d.id} staged — reply matching falls back to email): ${errMsg(e)}`);
        }
      }
    } catch (e) {
      gaps.push(`Gmail draft create failed (draft ${d.id}): ${errMsg(e)}`);
    }
  }
  // Fully staged only if the single primary draft was created this run (no cap hold / subject-missing / create failure).
  return { created, staged: drafts.length > 0 && created === pending.length, noEmailDrafts: false, alternates, gaps };
}

/** A clickable LinkedIn markdown link for the dossier — the real profile when known, else a derived keyword
 *  search (labeled "search"). Always returns a link so the operator never sees a bare/empty LinkedIn line. */
function dossierLinkedinLink(d: Awaited<ReturnType<typeof getContactDossier>>): string {
  if (d?.linkedinUrl) return `[LinkedIn](${d.linkedinUrl})`;
  const firstName = (d?.fullName ?? '').trim().split(/\s+/)[0] || undefined;
  return `[LinkedIn search](${linkedinSearchUrl(firstName, d?.company ?? undefined, d?.title ?? undefined)})`;
}

/** The approval dossier comment body (all relevant prospect info goes on the ticket on approval).
 *  Posts whatever's known — the work email shows a "reveal pending — Phase C" placeholder until a reveal lands,
 *  and the name is the real (un-masked) one once a Phase-C reveal has captured it. Async because it inlines the
 *  approved SOCIAL/LinkedIn draft body so a social lead is copy-paste-ready on approval. */
async function approvalDossierBody(
  contactId: string,
  d: Awaited<ReturnType<typeof getContactDossier>>,
  via: string,
  note: string,
  draftsAffected: number,
  stagedCount: number,
  phase: 'A' | 'B' | 'C',
  gaps: string[],
): Promise<string> {
  const titleCo = [d?.title, d?.company].filter(Boolean).join(' @ ');
  const L: string[] = [];
  L.push(`**Prospect:** ${d?.fullName ?? '(unknown)'}${titleCo ? ` — ${titleCo}` : ''}`);
  L.push(`**Email:** ${d?.workEmail ?? '_not revealed yet — on-demand reveal is Phase C_'}`);
  L.push(`**LinkedIn:** ${dossierLinkedinLink(d)}`); // always a link (real profile or derived search)
  L.push(`**Channel:** ${d?.channel ?? '—'}${d?.hookId ? ` · **Hook:** \`${d.hookId}\`` : ''}`);
  L.push('');
  const send =
    phase === 'A'
      ? '_Phase A: nothing staged — Gmail-draft staging is Phase B/C._'
      : stagedCount > 0
        ? `**${stagedCount} Gmail draft(s) staged** in your review inbox — send by hand (never auto-sent).`
        : d?.channel && d.channel !== 'email'
          ? `Social lead — send the approved ${d.channel} draft(s) by hand (no Gmail step).`
          : '_No Gmail draft staged this run (no revealed email yet, or already staged — see gaps)._';
  L.push(send);

  // Inline the approved SOCIAL/LinkedIn draft body so it's copy-paste-ready on approval. The
  // social body isn't staged to Gmail (no email step), so without this it never re-surfaces on approval.
  // Best-effort: a fetch failure logs a gap and the rest of the dossier still posts.
  try {
    const social = await getApprovedSocialDraftsForContact(contactId);
    if (social.length) {
      L.push('');
      L.push('**Approved social draft(s) — copy-paste ready:**');
      if (d?.linkedinUrl) L.push(`Send on: ${d.linkedinUrl}`);
      for (const s of social) {
        L.push('');
        L.push(`_${s.channel}:_`);
        L.push('```');
        L.push(s.body);
        L.push('```');
      }
    }
  } catch (e) {
    gaps.push(`social draft surface failed: ${errMsg(e)}`);
  }

  if (draftsAffected > 0) L.push(`\n_${draftsAffected} draft(s) marked **approved_to_send** (via ${via})._`);
  if (note) L.push(`\n**Noted edits:** ${note}`);
  return L.join('\n');
}

export async function processApprovals(config: Config): Promise<ApprovalSummary> {
  assertAgentAuth();

  const coordinator = new Coordinator(config);
  await coordinator.init();

  const processed: ApprovalOutcome[] = [];
  const conflicts: string[] = [];
  const gaps: string[] = [];

  // Meters the Phase-C on-demand email reveal against the per-run + monthly Apollo caps (no full
  // run here, so runId = null, the calibration.ts pattern). Unused in Phase A/B (no reveal spend). The
  // reserve/confirm path also writes the apollo_credit_ledger, so on-demand reveals count toward the cap.
  const accountant = new CreditAccountant(null, config.apolloRunCreditBudget, config.apolloMonthlyCreditBudget);

  if (!coordinator.isEnabled) {
    gaps.push('Linear not configured — approvals skipped');
    return summarize(processed, [], [], [], conflicts, gaps, coordinator);
  }

  const issues = await coordinator.listSignals();
  process.stderr.write(`\nApprovals — scanning ${issues.length} ticket(s) for operator gestures\n`);

  // Outcome gestures (positive/meeting) → ab_log — a separate pass from approve/hold (independent axis).
  const outcomes = await reconcileOutcomeGestures(issues, gaps);

  // Disposition gestures → enact close/timeout on exhausted (`needs_disposition`) cards — another
  // independent axis. Runs before the approve/hold loop; an ENACTED card's id goes in dispositionHandledIds so
  // that loop skips it (it moved to Held/Timeout, but the loop sees the stale In Sequence issue — a coexisting
  // `hold` would otherwise pull it back out of the Timeout parking lot).
  const dispositionHandledIds = new Set<string>();
  const dispositions = await reconcileDispositions(issues, coordinator, new Date().toISOString(), gaps, dispositionHandledIds);

  // LinkedIn-send declarations → ignite the cadence clock + move Staged→In Sequence. A fourth independent
  // axis, reusing the loaded `issues`. The approve/hold loop's Staged/In-Sequence skip-guard means a card ignited
  // here (and its stale in-memory 'Staged' state) is left untouched by that loop; a NEW `hold` still flows through.
  // Shares dispositionHandledIds so a card a disposition just enacted isn't also ignited (defense in depth).
  const linkedinSends = await reconcileLinkedinSends(issues, coordinator, config, gaps, dispositionHandledIds);

  for (const issue of issues) {
    if (dispositionHandledIds.has(issue.id)) continue; // a disposition was enacted on this card this run — done
    const det = decisionFor(issue, (config.operatorLinearUsers ?? []).length > 0);
    if (!det) continue;
    if ('conflict' in det) {
      conflicts.push(`${issue.identifier} (${issue.title}): both approve + hold on the board, no comment to break the tie — skipped`);
      continue;
    }
    if ('unattributedApprove' in det) {
      gaps.push(`[${issue.identifier}] in Approved but not acted on: ${det.reason}. Comment \`approve\`, or have a person in GTM_OPERATOR_LINEAR_USERS move the card or add the \`approved\` label.`);
      continue;
    }

    // Already-staged / live-sequence ticket: its drafts are in Gmail and the operator's original 'approve'
    // gesture persists, so decisionFor keeps returning 'approve'. Re-processing would bounce it back to
    // 'Approved' and re-stage, so skip the approve axis. (Outcome gestures were handled above by
    // reconcileOutcomeGestures; a NEW 'hold' still flows through below so the operator can pull it back —
    // including an In Sequence card.)
    if ((issue.stateName === 'Staged' || issue.stateName === 'In Sequence') && det.decision === 'approve') continue;

    // Only PROSPECT tickets have a contacts row anchored to them; brief/intake/request tickets resolve
    // to null and are ignored here (they're handled by other lanes).
    let contact: Awaited<ReturnType<typeof getContactByLinearIssueId>> = null;
    try {
      contact = await getContactByLinearIssueId(issue.id);
    } catch (e) {
      gaps.push(`[${issue.identifier}] contact lookup failed: ${errMsg(e)}`);
      continue;
    }
    if (!contact) continue;

    const target: 'approved' | 'held' = det.decision === 'approve' ? 'approved' : 'held';
    const targetState = det.decision === 'approve' ? 'Approved' : 'Held';
    const targetLabel = det.decision === 'approve' ? 'approved' : 'hold';
    const crmAgrees = contact.status === target;
    const boardAgrees = issue.stateName === targetState && issue.labels.some((l) => l.name.toLowerCase() === targetLabel);
    // Phase B/C may still owe a Gmail draft for an ALREADY-approved contact (e.g. approved under Phase A,
    // then the operator flipped GTM_ROLLOUT_PHASE). So don't short-circuit an approve while drafts can be
    // staged — the gmail_draft_id idempotency guard makes re-staging a no-op when nothing is pending.
    const mayStageDrafts = det.decision === 'approve' && config.rolloutPhase !== 'A';
    // Fully recorded AND board already consistent ⇒ nothing to do (idempotent + quiet across re-runs).
    if (crmAgrees && boardAgrees && !mayStageDrafts) continue;

    // A NEW decision is one the CRM doesn't already reflect. crmAgrees && !boardAgrees ⇒ the CRM was
    // recorded but a prior board write failed, or the lead was auto-held by the PM (contact already
    // 'held') — re-normalize the board only; don't re-write the CRM or re-post a confirmation.
    const isNewDecision = !crmAgrees;
    let draftsAffected = 0;
    if (isNewDecision) {
      try {
        draftsAffected = await setApprovalForContact(contact.id, target, det.note || null);
      } catch (e) {
        gaps.push(`[${issue.identifier}] approval write failed: ${errMsg(e)}`);
        continue;
      }
    }

    // Normalize the board so all three gestures converge — and re-fix a desynced board on a later run.
    await coordinator.transition(issue.id, targetState);
    const labelId = coordinator.labelId(targetLabel);
    if (labelId && !issue.labels.some((l) => l.id === labelId)) {
      await coordinator.setLabels(issue.id, [...new Set([...issue.labels.map((l) => l.id), labelId])]);
    }

    // Phase B/C: stage this contact's approved email drafts as Gmail DRAFTS (never sends). No-op
    // in Phase A. Runs for re-normalized approvals too (idempotent), so a Phase flip stages prior approvals.
    let stagedCount = 0;
    let readyToStage = false; // lifted out of the staging block so the dossier post (below) can see it
    let readyViaSocialOnly = false; // the SOCIAL-only staging path fired (no Gmail step) — gates the send affordance below
    if (det.decision === 'approve' && config.rolloutPhase !== 'A') {
      const res = await stageApprovedDraftsToGmail(contact, config, accountant);
      stagedCount = res.created;
      for (const m of res.gaps) gaps.push(`[${issue.identifier}] ${m}`);
      if (stagedCount > 0) process.stderr.write(`  ✉️  ${issue.identifier} staged ${stagedCount} Gmail draft(s)\n`);
      // Is this lead now "ready to send" → move it OUT of the approval queue? Email lead: ready once ALL its
      // email drafts are in Gmail (res.staged). SOCIAL-only lead (no email drafts): ready immediately — the
      // operator sends on LinkedIn/X by hand, no Gmail step — as long as it actually has approved social
      // drafts (guards the 0-draft 'approved but nothing to send' edge from transitioning).
      readyToStage = res.staged;
      if (!readyToStage && res.noEmailDrafts) {
        try {
          readyToStage = (await countApprovedSocialDrafts(contact.id)) > 0;
          readyViaSocialOnly = readyToStage;
        } catch (e) {
          gaps.push(`[${issue.identifier}] social-draft check failed: ${errMsg(e)}`);
        }
      }
      // Surface the OTHER A/B angle on the card (one email per person: the alternate is NOT staged
      // to Gmail). Posted only on the run that actually stages the primary (stagedCount>0), so it never spams a
      // re-normalized/already-staged lead. Best-effort + isolated: a Linear failure is a gap, never blocks.
      if (stagedCount > 0 && res.alternates.length > 0) {
        try {
          const altBody = res.alternates
            .map((a) => `**Variant ${a.variantId ?? '?'}** — subj: ${a.subject ?? '(none)'}\n\n${a.body}`)
            .join('\n\n---\n\n');
          await coordinator.postWork(
            issue.id,
            'PM — alternate A/B variant (not staged)',
            `One email per person: the primary variant is in your Gmail drafts. The other angle the Drafter wrote is below — swap it into the draft if you prefer it (it was NOT staged):\n\n${altBody}`,
          );
        } catch (e) {
          gaps.push(`[${issue.identifier}] alternate-variant post failed: ${errMsg(e)}`);
        }
      }
      // (The 'Staged' move is BELOW the dossier post — so a failed dossier leaves the ticket in 'Approved' and
      //  retries next run instead of being stranded behind the Staged skip-guard with no dossier.)
    }

    // On approval, the PM posts the FULL prospect dossier to the ticket (name,
    // email, title/company, channel/hook, send instructions). Fires on a NEW approval OR the run that newly STAGES
    // an already-approved lead — so a Phase-C reveal's real name + email land even when the approval was recorded
    // earlier. Read FRESH (after any reveal/stage above) so it carries the just-revealed values. Posted BEFORE the
    // 'Staged' move below so a failed post self-heals on the next run.
    let dossierPosted = false;
    if (det.decision === 'approve' && (isNewDecision || readyToStage)) {
      try {
        const dossier = await getContactDossier(contact.id);
        const dossierBody = await approvalDossierBody(contact.id, dossier, det.via, det.note, draftsAffected, stagedCount, config.rolloutPhase, gaps);
        await coordinator.postWork(issue.id, 'Operator — APPROVED ✅', dossierBody);
        dossierPosted = true;
      } catch (e) {
        gaps.push(`[${issue.identifier}] dossier post failed (ticket stays Approved — retries next run): ${errMsg(e)}`);
      }
    }

    // Ready AND the dossier landed → move OUT of the approval queue into 'Staged' (the approved tag can't re-batch
    // it — the skip-guard keys on this state), swap 'approved'→'staged', and START the CRM lifecycle at 'drafted'.
    // Gated on dossierPosted so a transient Linear failure on the dossier self-heals on the next run.
    if (readyToStage && dossierPosted) {
      await coordinator.transition(issue.id, 'Staged');
      const stagedLabelId = coordinator.labelId('staged');
      const approvedLabelId = coordinator.labelId('approved');
      if (stagedLabelId) {
        const keep = issue.labels.map((l) => l.id).filter((id) => id !== approvedLabelId);
        await coordinator.setLabels(issue.id, [...new Set([...keep, stagedLabelId])]);
      }
      // SOCIAL-only staging has no Gmail step, so 'Staged' with an empty Gmail box can read as "draft missing".
      // Tell the operator ON the card that the send artifact lives here: every approved LinkedIn message copy-paste-ready + the `linkedin-sent` next step.
      // Posted on the run that performs the transition (this block; the Staged skip-guard keeps a staged card
      // from re-entering — the alternates-post idempotency pattern; like the dossier, a silently-failed Staged
      // move self-heals by re-posting next run). Best-effort + isolated: a failure is a gap, and the dossier
      // above already carries the copy.
      if (readyViaSocialOnly) {
        try {
          const social = await getApprovedSocialDraftsForContact(contact.id);
          // variant_id is FREE-FORM model output — label a message connect/post-accept ONLY when its id
          // self-identifies (never guess: mislabeling the post-accept note as the connection request would
          // send "thanks for connecting" to a stranger). Opaque ids get a neutral variant label instead.
          const roleOf = (v: string | null): 'connect' | 'accept' | null =>
            /accept/i.test(v ?? '') ? 'accept' : /connect/i.test(v ?? '') ? 'connect' : null;
          const rank = { connect: 0, accept: 1, null: 2 } as const;
          const li = social
            .filter((s) => s.channel === 'linkedin')
            .sort((a, b) => rank[roleOf(a.variantId) ?? 'null'] - rank[roleOf(b.variantId) ?? 'null'] || a.id.localeCompare(b.id));
          if (li.length > 0) {
            // The header claims a post-accept message only when one self-identifies (same never-guess rule).
            const hasAccept = li.some((s) => roleOf(s.variantId) === 'accept');
            const B: string[] = [];
            B.push('There is NO Gmail draft for this lead — a LinkedIn send has no Gmail step. **The send artifact lives on THIS card.**');
            B.push('');
            B.push(
              li.length > 1
                ? hasAccept
                  ? '**Approved LinkedIn messages — copy-paste ready** (the post-accept message lives on this card too — it goes out after they accept):'
                  : '**Approved LinkedIn messages — copy-paste ready** (every message for this lead lives on this card):'
                : '**Approved LinkedIn message — copy-paste ready:**',
            );
            for (const s of li) {
              const role = roleOf(s.variantId);
              B.push('');
              B.push(
                role === 'connect'
                  ? li.length > 1
                    ? '_Connection request (send this first):_'
                    : '_Connection request:_'
                  : role === 'accept'
                    ? '_Post-accept message (send after they accept):_'
                    : `_Variant \`${s.variantId ?? '?'}\`:_`,
              );
              B.push('```');
              B.push(s.body);
              B.push('```');
            }
            B.push('');
            B.push('**Next step:** send this on LinkedIn, then add the `linkedin-sent` label to this card — that starts the follow-up clock.');
            await coordinator.postWork(issue.id, 'PM — ready to send on LinkedIn 📤', B.join('\n'));
          }
        } catch (e) {
          gaps.push(`[${issue.identifier}] LinkedIn send-affordance post failed (dossier above still carries the copy): ${errMsg(e)}`);
        }
      }
      try {
        await advanceLifecycleStage(contact.id, 'drafted');
      } catch (e) {
        gaps.push(`[${issue.identifier}] lifecycle start failed: ${errMsg(e)}`);
      }
      process.stderr.write(`  📦 ${issue.identifier} → Staged (lifecycle: drafted)\n`);
    }

    if (!isNewDecision) {
      process.stderr.write(`  ↻ ${issue.identifier} board re-normalized → ${targetState}\n`);
      continue;
    }

    // An approval with no QA-passed draft has nothing to send — most likely a gesture on the wrong ticket.
    if (det.decision === 'approve' && draftsAffected === 0) {
      gaps.push(`[${issue.identifier}] approved but 0 QA-passed drafts — nothing to stage (check the ticket)`);
    }

    // Approve's confirmation IS the dossier (posted above). Hold posts its own note here.
    if (det.decision === 'hold') {
      // A manual hold STOPS any live sequence: setApprovalForContact only sets contacts.status,
      // which the follow-up scheduler doesn't read, so an In-Sequence card the operator holds would keep
      // generating Touch-N. stopCampaign clears campaign_state.status (the gate the scheduler DOES read).
      // Idempotent + best-effort: no campaign / already stopped → 0-row no-op; a failure logs a gap, never
      // blocks the hold. (positive/meeting need no stop here — reconcileOutcomeGestures advances lifecycle_stage
      // to a terminal value, which getDueCampaigns already excludes.)
      try {
        await stopCampaign(contact.id, 'stopped_manual');
      } catch (e) {
        gaps.push(`[${issue.identifier}] campaign stop (manual hold) failed: ${errMsg(e)}`);
      }
      // The sequence is stopped — a stale `follow-up-held` flag (a due touch the scheduler couldn't stage) no
      // longer applies; drop it so the manually-held card doesn't keep reading as a retrying follow-up.
      await coordinator.clearHold(issue.id);
      const body = `Hold recorded (via ${det.via}). Draft(s) held; this lead will not be staged.` + (det.note ? `\n\n**Note:** ${det.note}` : '');
      await coordinator.postWork(issue.id, 'Operator — HELD ⏸', body);
    }

    processed.push({ identifier: issue.identifier, title: issue.title, decision: det.decision, via: det.via, draftsAffected, note: det.note });
    process.stderr.write(`  ${det.decision === 'approve' ? '✅' : '⏸'} ${issue.identifier} ${issue.title} (via ${det.via})\n`);
  }

  // Fold in any credit-ledger gaps the accountant accumulated during Phase-C reveals (write retries, etc.).
  return summarize(
    processed,
    outcomes,
    dispositions,
    linkedinSends,
    conflicts,
    [...gaps, ...accountant.takeGaps(), ...coordinator.gaps.map((g) => `[${g.phase}] ${g.message}`)],
    coordinator,
  );
}

function summarize(processed: ApprovalOutcome[], outcomes: OutcomeRecord[], dispositions: DispositionRecord[], linkedinSends: LinkedinSendRecord[], conflicts: string[], gaps: string[], _coordinator: Coordinator): ApprovalSummary {
  const approved = processed.filter((p) => p.decision === 'approve');
  const held = processed.filter((p) => p.decision === 'hold');
  const L: string[] = [];
  L.push(`# Approvals — ${new Date().toISOString().slice(0, 10)}`);
  L.push('');
  const credited = outcomes.filter((o) => o.credited > 0);
  const linkedinIgnited = linkedinSends.filter((s) => s.ignited);
  L.push(`- Approved: **${approved.length}** · Held: **${held.length}** · Outcomes: **${credited.length}** · Dispositions: **${dispositions.length}** · LinkedIn started: **${linkedinIgnited.length}** · Conflicts: ${conflicts.length} · Gaps: ${gaps.length}`);
  if (processed.length) {
    L.push('');
    L.push('## Recorded');
    for (const p of processed) {
      L.push(`- ${p.decision === 'approve' ? '✅' : '⏸'} **${p.identifier}** ${p.title} — via ${p.via}` + (p.decision === 'approve' ? ` · ${p.draftsAffected} draft(s) → approved_to_send` : '') + (p.note ? ` · note: ${p.note}` : ''));
    }
  }
  if (credited.length) {
    L.push('');
    L.push('## Outcomes recorded (→ ab_log learning)');
    for (const o of credited) L.push(`- 📈 **${o.identifier}** ${o.title} — ${o.outcome} (credited ${o.credited} touch)`);
  }
  if (dispositions.length) {
    L.push('');
    L.push('## Dispositions enacted (exhausted sequences)');
    for (const d of dispositions) L.push(`- 🔀 **${d.identifier}** ${d.title} — ${d.kind === 'close' ? 'Cancelled (closed)' : d.kind === 'multithread' ? 'Multi-thread (recycling)' : 'Timeout (nurturing)'}`);
  }
  if (linkedinIgnited.length) {
    L.push('');
    L.push('## LinkedIn sequences started (you declared the send)');
    for (const s of linkedinIgnited) L.push(`- 💼 **${s.identifier}** ${s.title} — cadence clock ignited → In Sequence`);
  }
  if (conflicts.length) {
    L.push('');
    L.push('## Conflicts (need an explicit gesture)');
    for (const c of conflicts) L.push(`- ${c}`);
  }
  if (gaps.length) {
    L.push('');
    L.push('<details><summary>Gaps</summary>');
    L.push('');
    for (const g of gaps) L.push(`- ${g}`);
    L.push('</details>');
  }
  L.push('');
  L.push('_No autonomous send: approvals are recorded; in Phase B/C approved drafts are staged as Gmail drafts for the operator to send by hand._');
  return { processed, outcomes, dispositions, linkedinSends, conflicts, gaps, markdown: L.join('\n') };
}
