// Follow-ups — the campaign scheduler.
//
// For each ACTIVE sequence whose cadence clock is due, generate the next follow-up touch, STAGE it (Phase
// B/C) as a threaded Gmail draft, and advance the clock — reusing the existing per-lead generation: re-check
// (fail-safe) → draftFollowup → QA → persist → stage → advanceCampaignTouch. Idempotent (the touch-number
// compare-and-swap + the gmail_draft_id skip) and cap-bound (the same rolling-7d email cap).
//
// SAFETY:
//  • No autonomous send — staging only mints a Gmail DRAFT (gmail.ts has no send path). The operator sends by hand.
//  • No send after a reply — the due-query already excludes replied/stopped/dnc/exhausted contacts; this
//    re-checks each per-lead and HOLDS on any uncertainty.
//  • NO SKIPPED TOUCH — the clock advance differs by phase. Phase A (dry-run, no sends) advances on an
//    EMIT-based clock (now + cadenceDays) to exercise the loop. Phase B/C CLEAR the clock (null): the next
//    touch's cadence anchors on the operator's REAL send of the staged draft, re-detected by intake's thread-first
//    igniteOrAnchorCampaign. Without a real send the sequence simply waits (getDueCampaigns excludes a null
//    due-date) — it never advances PAST a staged-but-unsent touch.
//  • A stage that fails or is cap-held HOLDS the touch (no advance) so it retries next run — the clock never
//    moves past a touch that did not reach the mailbox.
//  • assertAgentAuth() runs first (refuses a run whose Claude credentials don't match GTM_AUTH_MODE).

import type { Config } from '../config';
import type {
  RunContext,
  QualifiedLead,
  EnrichResult,
  DraftPackage,
  Draft,
  QaResult,
  QaFlag,
  Channel,
  LearningsDoc,
  PlaybookDoc,
  HookPerformanceRow,
  RunMemoryEntry,
} from '../pipeline/types';
import { assertAgentAuth } from '../guardrails/index';
import { CreditAccountant } from '../agents/credit-accountant';
import { TokenAccountant } from '../agents/token-accountant';
import { buildIdempotencyKey, errMsg, draftKey, pairRevisedByIdentity } from '../pipeline/util';
import { draftFollowup, redraft } from '../pipeline/draft';
import { qa } from '../pipeline/qa';
import { createDraft, getThreadHeaders, stripReplyPrefix } from '../integrations/gmail';
import { Coordinator } from './coordinator';
import {
  openRunState,
  closeRunState,
  insertRunMetrics,
  getEmailStagingBudget,
  getDueCampaigns,
  getCampaignState,
  getPriorTouches,
  advanceCampaignTouch,
  upsertDraft,
  getContactWorkEmail,
  setDraftGmailDraftId,
  setDraftGmailThreadId,
  recordStagedEmail,
  getContactTicketId,
  getActiveLearnings,
  getActivePlaybook,
  getHookPerformance,
  getRecentRunMemory,
  appendAbLog,
  abLogTouchExists,
  type DueCampaign,
} from '../integrations/supabase';

/** What ONE due follow-up WOULD do, in --dry-run: the resolved recipient/thread/subject + the clock move,
 *  collected instead of writing. The whole point is to rehearse the Phase-B staging path against real data
 *  while writing/sending NOTHING. */
export interface PlanEntry {
  contactId: string;
  touchNumber: number;
  recipient: string;
  subject: string | null;
  threadId: string | null;
  inReplyTo: string | null;
  bodyPreview: string;
  nextDue: string | null; // what next_touch_due_at WOULD become (null in B/C — awaits the operator's send)
  exhausts: boolean; // would this touch exhaust the sequence?
}

export interface FollowupsSummary {
  due: number;
  advanced: number;
  staged: number; // Gmail follow-up drafts staged this run (0 in Phase A / dry-run); each advanced B/C touch stages one
  socialPosted: number; // LinkedIn/X follow-ups posted to the board this run (no Gmail draft; manual send)
  planned: number; // --dry-run only: follow-ups that WOULD stage (no write performed)
  held: number;
  skipped: number;
  /** Drafts that failed first QA but passed after a revision round this run (rescued-by-revision). */
  qaRescuedByRevision: number;
  dryRun: boolean;
  plans: PlanEntry[]; // --dry-run only
  gaps: string[];
  markdown: string;
}

type Disposition = 'advanced' | 'held' | 'skipped' | 'planned';
interface LeadResult {
  disposition: Disposition;
  staged: number; // 1 when this touch staged a Gmail draft (Phase B/C email), else 0
  channel?: string; // the campaign's channel (set on an 'advanced' result), so run_state can split email vs linkedin/x
  plan?: PlanEntry; // set only on a 'planned' (dry-run) result
}

/** A run-scoped, in-process budget of email slots (= the rolling-7d cap headroom at run start). reserve()
 *  and release() are SYNCHRONOUS, so under JS's cooperative concurrency (mapPool's workers only interleave
 *  at awaits) the check-and-decrement is atomic — N concurrent stages can never jointly take more slots than
 *  exist. This is the HARD in-run cap bound; the per-stage getEmailStagingBudget re-read layered on top stays
 *  for cross-cron awareness (another cron staging mid-run). One reserved slot == one minted Gmail draft. */
interface CapReservation {
  reserve(): boolean;
  release(): void;
}
function makeCapReservation(headroom: number): CapReservation {
  let slots = Math.max(0, headroom);
  return {
    reserve: () => (slots > 0 ? ((slots -= 1), true) : false),
    release: () => void (slots += 1),
  };
}

const emptyEnrich = (): EnrichResult => ({ enriched: [], queuedForApproval: [], creditsSpentTotal: 0 });

/** Concurrency-limited map (mirrors pipeline.mapPool — inlined to keep this orchestrator off the heavy
 *  pipeline import chain). A worker pool of `limit` drains the items in order. */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length || 1) }, worker));
  return out;
}

/** A synthetic QualifiedLead from a due campaign + the stored contact/account context, so the follow-up
 *  Drafter receives the same shape it gets for a Touch-1 lead. hooksUsedForContact drives the fresh-hook rule (no hook repeats for a contact). */
function syntheticLead(d: DueCampaign): QualifiedLead {
  const firstName = (d.contact.fullName || '').trim().split(/\s+/)[0] || 'there';
  return {
    contact: {
      apolloContactId: d.contact.apolloContactId ?? '',
      accountRef: d.contactId,
      companyName: d.contact.company ?? '',
      firstName,
      maskedLastName: '',
      title: d.contact.title ?? '',
      hasEmail: true,
      triggerSignal: d.contact.triggerSignal ?? '',
      signalSource: 'apollo',
      icpFitRationale: d.contact.icpFitRationale ?? '',
    },
    score: 0,
    scoreBreakdown: { icpFit: 0, signalStrength: 0, timing: 0, reachability: 0, strategicValue: 0 },
    tier: 'A',
    disposition: 'pursue',
    assignedChannel: (d.contact.assignedChannel ?? d.channel) as Channel,
    assignedHookId: d.contact.assignedHookId ?? '',
    enrichmentNeed: 'not_needed',
    rationale: 'campaign follow-up',
    contactUuid: d.contactId,
    hooksUsedForContact: d.hooksUsed,
  };
}

/**
 * Follow-up revision parity. Touch-1 gets draft → qa → reviseOnce (redraft + re-QA) in pipeline.ts; a
 * follow-up gets the SAME revision cycle before holding, instead of a hard HOLD on any flag: QA once; if it returned REVISABLE issues (revisionRequests), the Drafter
 * revises ONCE, then re-QA; the revised draft is trusted on its SECOND verdict only (no re-loop). HELD semantics
 * are preserved by the caller — a draft that still fails after its one revision simply isn't in `passed`, so the
 * caller HOLDS it (no persist/stage/advance). A follow-up is single-variant, so there is no A/B sibling to
 * reassemble; the reconstructed package is just the revised draft.
 *
 * Returns the merged QaResult: originally-passed drafts + any revised draft that passed re-QA in `passed`;
 * everything else flagged. Never throws (the caller wraps QA/redraft failures into a HOLD).
 */
async function qaWithRevision(ctx: RunContext, packages: DraftPackage[], lead: QualifiedLead): Promise<QaResult> {
  const first = await qa(ctx, packages, [lead]);
  if (first.revisionRequests.length === 0) return first;

  const leadById = new Map([[lead.contact.apolloContactId, lead]]);

  // Default 1 round = a single revision cycle; up to 2 (config-clamped) re-enters the SAME
  // redraft→re-QA cycle only for a still-failing revised draft. The follow-ups cron has only the 8-min
  // per-agent cap (no 45-min phase ceiling), which is why the clamp ceiling is 2. Belt-and-suspenders clamp
  // in case a caller hands an out-of-range config (loadConfig already clamps [1,2]).
  const rounds = Math.min(2, Math.max(1, ctx.config.qaReviseRounds ?? 1));

  const passed: Draft[] = [...first.passed];
  const flagged = [...first.flagged];
  let fixed = 0;

  // latestByKey: the newest revised draft for every touched draft (rescued OR still-pending), keyed by its
  // STABLE (original) draftKey (stable only because we re-stamp identity below). Single-variant here, so no
  // A/B sibling to preserve, but the accumulator keeps the per-round view correct across rounds.
  const latestByKey = new Map<string, Draft>();
  // The freshest view of every package (originals with the latest revisions overlaid) — fed to BOTH redraft
  // (round-2 siblings reflect round-1 revisions) and the re-QA reconstruction. Round 1 = originals (no-op overlay).
  const latestPackages = (): DraftPackage[] => packages.map((p) => ({ apolloContactId: p.apolloContactId, drafts: p.drafts.map((dr) => latestByKey.get(draftKey(dr)) ?? dr) }));
  // pending: revision requests not yet rescued. `origReq.reason` (the FIRST QA reason) is preserved for the
  // final hold text so classifyQaHold still classifies on the original reason; `reason` is the freshest QA
  // feedback fed to the next redraft; `current` is the latest draft to revise.
  let pending = first.revisionRequests.map((req) => ({ origReq: req, current: req.draft, reason: req.reason, guardrail: req.guardrail }));
  let lastSummary = first.summary;
  let completedRounds = 0;

  for (let round = 1; round <= rounds && pending.length > 0; round++) {
    // A mid-round agent throw (redraft / re-QA) must NOT discard earlier rounds' COMPLETED rescues — keep all
    // accumulated state and stop looping. No extra reporting here (parity note: the nightly logs to runLog):
    // the entries still pending flag below, and the caller's held() path already reports the hold.
    try {
      // Two-pass pairing + identity re-stamp (pairRevisedByIdentity): exact draftKey match first (order-
      // independent), then a same-contact index fallback for an identity-MUTATED return — a model that drops
      // isFollowup/variantId can't make us silently re-QA the original flawed draft, and a dropped/reordered
      // return can never cross-stamp contacts (a follow-up batch is single-contact today, but the guarantee is
      // uniform with the nightly). An unpaired request keeps no entry (→ `?? current` fallback re-flags the
      // original — safe degradation). Only subject/body/proof change on a revision.
      const reqsForRound: QaFlag[] = pending.map((p) => ({ draft: p.current, reason: p.reason, guardrail: p.guardrail }));
      const revised = await redraft(ctx, reqsForRound, leadById, latestPackages());
      for (const [k, stamped] of pairRevisedByIdentity(reqsForRound, revised)) latestByKey.set(k, stamped);

      // Re-assemble each revised draft into its package for this round's re-QA (single-variant → the revised draft
      // is the whole package for that contact). Preserves priorTouches on the lead so the re-QA still sees the thread.
      const affected = new Set(reqsForRound.map((r) => r.draft.apolloContactId));
      const reconstructed: DraftPackage[] = latestPackages().filter((p) => affected.has(p.apolloContactId));

      const roundQa = await qa(ctx, reconstructed, [lead]);
      lastSummary = roundQa.summary || lastSummary;
      const roundPassedKeys = new Set(roundQa.passed.map(draftKey));
      const roundReasonByKey = new Map([...roundQa.revisionRequests, ...roundQa.flagged].map((f) => [draftKey(f.draft), f.reason]));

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
    } catch {
      break;
    }
  }

  // Anything still pending flags with its ORIGINAL reason (classifyQaHold + the caller's HOLD text depend on
  // it). ≥1 completed FULL round → the "Still failing QA after <N completed>" prefix; an aborted FIRST round
  // (no revision ever completed) → the plain original reason (the same outcome as a throw reaching the
  // caller's catch-all hold).
  const revisionWord = completedRounds === 1 ? 'one revision' : `${completedRounds} revisions`;
  for (const p of pending) {
    flagged.push({
      draft: p.current,
      reason: completedRounds === 0 ? p.origReq.reason : `Still failing QA after ${revisionWord} — ${p.origReq.reason}`,
      guardrail: p.guardrail,
    });
  }
  // Telemetry parity (unread on this cron — no Morning Brief here — but keeps the counter's meaning honest).
  ctx.qaRescuedCount += fixed;
  return { passed, flagged, revisionRequests: [], summary: lastSummary || first.summary };
}

/** The thread context a follow-up is staged under: the Touch-1 conversation's thread + parent
 *  Message-ID + the "Re: …" subject Gmail needs to attach the draft to it. */
interface ThreadCtx {
  threadId: string;
  inReplyTo: string;
  references: string;
  subject: string; // "Re: <stripped original subject>"
}

/**
 * Stage ONE follow-up email draft as a THREADED Gmail draft (Phase B/C). Mirrors
 * stageApprovedDraftsToGmail's contract — fresh fail-closed cap gate, gmail_draft_id idempotency, per-draft
 * cap debit — but threads under the campaign's Touch-1 conversation. NEVER sends (createDraft only mints a
 * draft). Returns null when the draft is in Gmail (newly staged OR already staged on a prior run); a hold-reason
 * STRING when it could not stage (cap reached / Gmail or persist failure) so the caller HOLDS the touch, records
 * the reason (in gaps[] + on the board), and does NOT advance the clock — the follow-up retries next run.
 */
async function stageFollowupDraft(
  args: { draftId: string; alreadyStaged: string | null; contactId: string; to: string; body: string; variantId: string; emailCap: number; perDay: number; capEnabled: boolean; thread: ThreadCtx; cap: CapReservation },
  gaps: string[],
): Promise<string | null> {
  // Idempotency: this exact draft already has a Gmail draft (a prior run staged it but failed to advance) —
  // do NOT create a second one (would duplicate the email + double-debit the cap). Treat as already staged.
  // No reservation taken: it was counted in a prior run's ledger, so it's already in this run's start budget.
  if (args.alreadyStaged) return null;

  // Hard pre-stage cap gate (the rolling 7-day cap and the per-day sub-cap) — read FRESH (the SMALLER of the rolling-7d
  // and calendar-day headroom) so net-new + earlier follow-ups staged this same window count (cross-cron
  // awareness). Fail CLOSED: a cap-read error holds rather than risk blowing a cap.
  let budget: number;
  try {
    budget = await getEmailStagingBudget(args.emailCap, args.perDay, args.capEnabled);
  } catch (e) {
    return `[${args.contactId}] cap read failed — follow-up staging held (fail-closed): ${errMsg(e)}`;
  }
  if (budget <= 0) {
    return `[${args.contactId}] email staging cap reached (≤${args.emailCap}/7d, ≤${args.perDay}/day) — follow-up held for a later run`;
  }
  // In-run hard bound (race-free under concurrent workers — see CapReservation). Reserve a slot just before
  // minting; if no slot is free this run's budget is spent → HOLD. Released only on a createDraft failure
  // below (no email minted); a successful mint KEEPS its slot (one slot == one email in the mailbox).
  if (!args.cap.reserve()) {
    return `[${args.contactId}] in-run email budget exhausted — follow-up held for a later run`;
  }

  let gmailDraftId: string;
  let gmailThreadId: string | undefined;
  try {
    ({ gmailDraftId, gmailThreadId } = await createDraft({
      to: args.to,
      subject: args.thread.subject,
      body: args.body,
      threadId: args.thread.threadId,
      inReplyTo: args.thread.inReplyTo,
      references: args.thread.references,
    }));
  } catch (e) {
    args.cap.release(); // no email minted — give the slot back to another due follow-up this run
    return `[${args.contactId}] follow-up Gmail draft create failed — held: ${errMsg(e)}`;
  }
  // CRITICAL first: record the gmail_draft_id (the idempotency key the next run skips on) so the just-created
  // Gmail draft can never be orphaned/duplicated. A failure here HOLDS (the draft exists; next run's
  // alreadyStaged guard relies on this write) — surface it rather than advance past an unrecorded stage.
  try {
    await setDraftGmailDraftId(args.draftId, gmailDraftId);
  } catch (e) {
    return `[${args.contactId}] follow-up gmail_draft_id persist failed — held: ${errMsg(e)}`;
  }
  // Debit the rolling-7d cap immediately (gmail_draft_id UNIQUE ⇒ recordStagedEmail swallows a rerun's 23505).
  // Best-effort: an under-count by one is the safe-direction error (the draft already exists, won't re-create).
  try {
    await recordStagedEmail({ contact_id: args.contactId, gmail_draft_id: gmailDraftId, subject: args.thread.subject, variant_id: args.variantId, status: 'staged' });
  } catch (e) {
    gaps.push(`[${args.contactId}] cap ledger write failed (follow-up staged — cap may under-count): ${errMsg(e)}`);
  }
  // Persist the thread id for stop-on-reply matching (best-effort). Prefer the threadId Gmail returned; fall
  // back to the campaign thread we threaded under (they should be the same).
  try {
    await setDraftGmailThreadId(args.draftId, gmailThreadId ?? args.thread.threadId);
  } catch (e) {
    gaps.push(`[${args.contactId}] follow-up thread-id persist failed (reply matching falls back to email): ${errMsg(e)}`);
  }
  return null;
}

/**
 * Surface a HELD due follow-up on its Linear card (the hold-visibility fix): resolve the contact→ticket link,
 * then hand the reason to coordinator.surfaceHold (which adds `follow-up-held` + posts ONE comment, latched on
 * the label so a chronic hold never re-posts). Best-effort + ISOLATED: a hold NEVER persists/stages/advances,
 * so any Linear failure (or a contact with no ticket) is purely a board gap — it can't change hold semantics.
 * Mirrors postFollowupToBoard's error handling: a failure adds a gap line and returns; it never throws.
 */
async function surfaceHoldToBoard(coordinator: Coordinator, contactId: string, reason: string, gaps: string[]): Promise<void> {
  try {
    const issueId = (await getContactTicketId(contactId))?.linearIssueId;
    if (!issueId) return; // Linear off, or this contact was never ticketed — nothing to surface.
    await coordinator.surfaceHold(issueId, reason);
  } catch (e) {
    gaps.push(`[${contactId}] hold surfacing failed (touch still held — Linear gap only): ${errMsg(e)}`);
  }
}

/**
 * Board surfacing: write a freshly-staged follow-up ONTO its Linear card so the operator
 * sees the draft + the recommended next touch, and bump the card to the TOP of the In Sequence column (Urgent +
 * `follow-up-due` — the action zone). EVERY staged touch owes a send, so EVERY touch floats to the top here.
 *
 * The FINAL touch is not retired with `sequence-done`/None on stage — it owes a send like any
 * other touch, so it gets the same Urgent + `follow-up-due` treatment; its PM reminder just flags that it's the
 * LAST touch and that re-engagement options follow once it's sent and its reply window elapses (the disposition
 * sweep surfaces them then). `sequence-done` belongs only to the terminal disposition (Close).
 *
 * Order matters: the Drafter draft is posted FIRST and the PM reminder LAST so the reminder lands on TOP
 * (Linear comments are newest-first; the card should read reminder-then-draft). Headings lead with a bold agent
 * name so the approval reader's AGENT_HEADING filter never reads them as operator gestures.
 *
 * Best-effort + ISOLATED: the touch has ALREADY staged + advanced when this runs, so any Linear failure
 * (or a contact with no ticket) is just a board gap — it NEVER blocks the stage/advance or re-sends a touch.
 */
async function postFollowupToBoard(
  coordinator: Coordinator,
  args: { contactId: string; touchNumber: number; maxTouches: number; hookId: string; subject: string | null; body: string; exhausts: boolean; cadenceDays: number; channel: string },
  gaps: string[],
): Promise<void> {
  const { contactId, touchNumber, maxTouches, hookId, exhausts, cadenceDays, channel } = args;
  // A LinkedIn/X follow-up has NO Gmail draft: the copy lives only on this card (manual send), and the
  // cadence runs on a fixed schedule (the emit clock) rather than re-anchoring on a detected send. So the PM
  // reminder language differs by channel — "in your inbox" + "re-anchors on your send" is email-only.
  const isSocial = channel !== 'email';
  const channelLabel = channel === 'linkedin' ? 'LinkedIn' : channel === 'x' ? 'X' : channel;
  const where = isSocial ? `on ${channelLabel} (copy on this card above — no inbox draft)` : 'staged (threaded) in your inbox';
  const nextClock = isSocial ? `Touch ${touchNumber + 1} will be due ~${cadenceDays}d from now (the cadence runs on a fixed schedule on this channel).` : `Touch ${touchNumber + 1} will be due ~${cadenceDays}d after you send (the cadence re-anchors on your send).`;
  try {
    const issueId = (await getContactTicketId(contactId))?.linearIssueId;
    if (!issueId) return; // Linear off, or this contact was never ticketed — nothing to surface.
    // The full draft copy ON the ticket (not only in Gmail). Posted FIRST → the PM reminder lands above it.
    const draftBody = `${args.subject ? `**Subject:** ${args.subject}\n\n` : ''}${args.body}`;
    await coordinator.postWork(issueId, `Drafter — Touch ${touchNumber}/${maxTouches} (fresh hook ${hookId})`, draftBody);
    if (exhausts) {
      // Final touch: it still owes a send. After you send it and ~cadence elapses with no reply, the
      // disposition sweep posts the re-engagement options right here. No `sequence-done` on stage.
      await coordinator.postWork(
        issueId,
        `PM — Touch ${touchNumber}/${maxTouches} · FINAL touch · due now`,
        `Send Touch ${touchNumber}/${maxTouches} now — the LAST touch, ${where}, fresh hook \`${hookId}\`. If there's no reply within ~${cadenceDays}d of your send, I'll surface re-engagement options (Timeout / Cancel / Multi-thread) on this card.`,
      );
    } else {
      // A due follow-up: send Touch N now; the next touch's clock is described per channel (see nextClock).
      await coordinator.postWork(
        issueId,
        `PM — Recommended next touch: Touch ${touchNumber} · due now`,
        `Send Touch ${touchNumber}/${maxTouches} now — ${where}, fresh hook \`${hookId}\`. ${nextClock}`,
      );
    }
    await coordinator.setPriority(issueId, 1); // Urgent — floats to the TOP of In Sequence (the action zone)
    await coordinator.addLabel(issueId, 'follow-up-due');
    // The touch that was held on prior runs just staged — drop `follow-up-held` so the card no longer reads as
    // stalled (mirrors how a detected send clears awaiting-send/follow-up-due). No-op when it was never held.
    await coordinator.clearHold(issueId);
  } catch (e) {
    gaps.push(`[${contactId}] board surfacing failed (follow-up staged + advanced — Linear gap only): ${errMsg(e)}`);
  }
}

/** Generate + persist + (Phase B/C) stage + advance ONE due follow-up. Never throws (degrades to a gap).
 *  dryRun: exercise the full read+generate+QA path, then RECORD the plan and stop — no persist/stage/advance. */
async function processOneFollowup(ctx: RunContext, d: DueCampaign, gaps: string[], cap: CapReservation, dryRun: boolean, coordinator: Coordinator): Promise<LeadResult> {
  const staging = ctx.config.rolloutPhase !== 'A';
  // A HOLD records its reason in gaps[] (the run-summary line) AND — outside dry-run — surfaces it on the Linear
  // card so the operator SEES a silently-retrying touch instead of a healthy-looking In Sequence card. The board
  // surface is best-effort + isolated (surfaceHold swallows Linear misses into a coordinator gap), and idempotent
  // across runs (the `follow-up-held` label is the latch — a chronic hold posts its comment only once). Hold
  // semantics are unchanged: no persist/stage/advance ever runs after this. `reason` is passed explicitly (never
  // read back off the shared gaps[] array) so concurrent workers can't cross the wires.
  const held = async (reason: string): Promise<LeadResult> => {
    gaps.push(reason);
    if (staging && !dryRun) await surfaceHoldToBoard(coordinator, d.contactId, reason, gaps);
    return { disposition: 'held', staged: 0 };
  };
  const skipped = (): LeadResult => ({ disposition: 'skipped', staged: 0 });
  // A LinkedIn/X campaign has NO Gmail step: the operator sends by hand on the channel and we surface the
  // copy on the board. So the email-staging machinery (recipient/thread resolution, Gmail draft, email cap, and
  // the null-clock "re-anchor on detected send") is BYPASSED for social. `emailStaging` gates that machinery; a
  // social campaign instead always advances on the EMIT clock (now + cadence), because there's no send to detect.
  const isSocial = d.channel !== 'email';
  const emailStaging = staging && !isSocial;

  // 1) Per-lead re-check (defense in depth). FAIL-SAFE: if the state read THROWS we HOLD — never generate
  //    a touch when we can't confirm the sequence is still active (the no-send-after-reply crux).
  let state: Awaited<ReturnType<typeof getCampaignState>>;
  try {
    state = await getCampaignState(d.contactId);
  } catch (e) {
    return await held(`[${d.contactId}] re-check failed — HELD (fail-safe): ${errMsg(e)}`);
  }
  // Stopped/exhausted since the due-query (a reply landed this morning), or already advanced by a concurrent
  // run (touch moved on) → skip. The due-query excluded terminal lifecycle; this catches an intra-run change.
  if (!state || state.status !== 'active' || state.touchNumber !== d.touchNumber) return skipped();

  // Hydrate the campaign's prior touches (subject/body/hook) so the Drafter never
  // repeats prior-touch copy and QA can see the real thread to catch conversation-level fabrication. The bound
  // is the touch being drafted (d.touchNumber + 1): only STRICTLY-prior touches count — a crashed prior run's
  // persisted same-touch attempt must never feed back as "prior" (it would false-flag its own hook as reused).
  // A read failure HOLDS (fail-safe, like the re-check above): with empty priorTouches QA's repetition (g2) and
  // conversation-grounding (g3) checks are silently vacuous, so a blind follow-up — the exact failure mode this
  // hydration exists to kill — would sail through unchecked. One run's delay is the right trade for a copy gate.
  let priorTouches: Awaited<ReturnType<typeof getPriorTouches>>;
  try {
    priorTouches = await getPriorTouches(d.contactId, d.touchNumber + 1);
  } catch (e) {
    return await held(`[${d.contactId}] prior-touch hydration failed — HELD (QA cannot gate follow-up copy blind): ${errMsg(e)}`);
  }
  const lead = { ...syntheticLead(d), priorTouches };
  const apolloId = lead.contact.apolloContactId;
  // Per-lead cadence — this campaign's own pace (set at ignition from the contact's touchPlan); fall back
  // to the engine default for a sequence started without one. Used by the Phase-A emit clock + the board reminder; in B/C
  // the clock is cleared and re-anchors on the operator's send (igniteOrAnchorCampaign uses the same value).
  const cadenceDays = d.cadenceDays ?? ctx.config.cadenceDays;
  const touchNumber = d.touchNumber + 1;

  // 2) Staging context (Phase B/C only) — resolve the recipient + thread BEFORE generation/persist so the
  //    persisted subject matches what we thread under. ANY missing piece HOLDS (no skipped touch); the
  //    follow-up retries next run once the gap clears.
  let thread: ThreadCtx | null = null;
  let to = '';
  if (emailStaging) {
    if (!d.gmailThreadId) {
      return await held(`[${d.contactId}] no campaign thread to follow up in — held`);
    }
    try {
      to = (await getContactWorkEmail(d.contactId)) ?? '';
    } catch (e) {
      return await held(`[${d.contactId}] recipient lookup failed — held: ${errMsg(e)}`);
    }
    if (!to) {
      return await held(`[${d.contactId}] no work_email for follow-up — held`);
    }
    let headers: Awaited<ReturnType<typeof getThreadHeaders>>;
    try {
      headers = await getThreadHeaders(d.gmailThreadId);
    } catch (e) {
      return await held(`[${d.contactId}] thread headers read failed — held: ${errMsg(e)}`);
    }
    if (!headers) {
      return await held(`[${d.contactId}] campaign thread has no parent Message-ID — held`);
    }
    thread = { threadId: d.gmailThreadId, inReplyTo: headers.messageId, references: headers.messageId, subject: `Re: ${stripReplyPrefix(headers.subject)}` };
  }

  // 3) Generate Touch-(N+1) with the per-contact fresh-hook exclusion + the prior-touch thread.
  let packages: DraftPackage[];
  try {
    packages = await draftFollowup(ctx, lead, emptyEnrich(), { touchNumber, excludeHooks: d.hooksUsed, priorTouches });
  } catch (e) {
    return await held(`[${d.contactId}] follow-up draft failed — held: ${errMsg(e)}`);
  }
  const drafts = packages.flatMap((p) => p.drafts).filter((dr) => dr.apolloContactId === apolloId);
  if (drafts.length === 0) {
    return await held(`[${d.contactId}] no follow-up draft produced — held`);
  }

  // 4) QA + revision (parity with Touch-1's draft→qa→reviseOnce). QA once; a REVISABLE flag
  //    gets up to GTM_QA_REVISE_ROUNDS Drafter revision(s) + re-QA before we give up. A draft still failing
  //    after its revision(s) (or a hard FLAG) is not in `passed` → HOLDS (retries next run). Never
  //    persist/stage/advance un-QA'd copy.
  let passed: typeof drafts;
  try {
    const qaResult = await qaWithRevision(ctx, packages, lead);
    passed = qaResult.passed.filter((dr) => dr.apolloContactId === apolloId);
  } catch (e) {
    return await held(`[${d.contactId}] QA failed — held: ${errMsg(e)}`);
  }
  if (passed.length === 0) {
    const rounds = Math.min(2, Math.max(1, ctx.config.qaReviseRounds ?? 1));
    const revisionWord = rounds === 1 ? 'one revision' : `${rounds} revisions`;
    return await held(`[${d.contactId}] follow-up flagged by QA (after ${revisionWord}) — held, retries next run`);
  }
  // A SOCIAL campaign must ship copy ON its channel. If the Drafter ignored the requested channel and
  // returned only an email draft, HOLD (never post email copy to the board as a "LinkedIn" touch, and never
  // let it slip into the email-staging branch below). The clock does NOT advance — it retries next run.
  if (isSocial) {
    const onChannel = passed.filter((dr) => dr.channel === d.channel);
    if (onChannel.length === 0) {
      return await held(`[${d.contactId}] follow-up not produced on channel ${d.channel} (got ${[...new Set(passed.map((dr) => dr.channel))].join('/')}) — held`);
    }
    passed = onChannel;
  }

  // 4.5) --dry-run boundary: every read + generation + QA above has run against real data; STOP here and
  //      record the plan. This single early-return is the write-free guarantee — none of the persist / stage /
  //      createDraft / cap-debit / advance below is reachable, so a dry-run touches NO Gmail draft, NO cap
  //      ledger, NO drafts/campaign_state/run_state row. (The reservation is untouched too — nothing minted.)
  if (dryRun) {
    const planDraft = (isSocial ? passed.find((dr) => dr.channel !== 'email') : passed.find((dr) => dr.channel === 'email')) ?? passed[0]!;
    return {
      disposition: 'planned',
      staged: 0,
      plan: {
        contactId: d.contactId,
        touchNumber,
        recipient: emailStaging ? to : isSocial ? `(${d.channel} — sent by hand, no recipient resolved)` : '(Phase A — no recipient resolved)',
        subject: emailStaging ? thread!.subject : planDraft.subject ?? null,
        threadId: emailStaging ? thread!.threadId : null,
        inReplyTo: emailStaging ? thread!.inReplyTo : null,
        bodyPreview: planDraft.body.slice(0, 240),
        // Mirror the real advanceCampaignTouch exactly: the clock clears (null) ONLY for email staging (B/C
        // re-anchor on the detected send); a social campaign (no detectable send) and Phase A both advance on the
        // EMIT clock (now + cadence) — for the final touch too (getDueCampaigns then excludes it via touch >= max).
        nextDue: emailStaging ? null : new Date(Date.parse(ctx.nowIso) + cadenceDays * 86400_000).toISOString(),
        exhausts: touchNumber >= d.maxTouches,
      },
    };
  }

  // 5) Persist + (Phase B/C) stage each QA-passed draft. review_status='approved' — the SEQUENCE was approved
  //    once; follow-ups aren't re-reviewed per touch. Phase A: send_status='not_sent', nothing staged.
  //    Phase B/C: send_status='approved_to_send', stage the email follow-up as a threaded Gmail draft. A
  //    persist OR stage failure HOLDS (no advance) so the clock never moves past an un-recorded/un-staged touch.
  let stagedCount = 0;
  for (const dr of passed) {
    const isEmail = dr.channel === 'email';
    // In B/C the email follow-up ships the threaded "Re: <Touch-1 subject>" (derived from the thread), not the
    // model's fresh subject — so QA gates the BODY here, and the shipped subject inherits Touch-1's QA pass.
    const subject = isEmail ? (emailStaging ? thread!.subject : dr.subject ?? null) : null;
    let persisted: Awaited<ReturnType<typeof upsertDraft>>;
    try {
      persisted = await upsertDraft({
        contact_id: d.contactId,
        run_id: ctx.runId,
        channel: dr.channel,
        variant_id: dr.variantId,
        hook_id: dr.hookId,
        is_followup: true,
        touch_number: touchNumber,
        subject,
        body: dr.body,
        proof_claims: dr.proofClaimsUsed ?? [],
        prospect_sources: dr.prospectSources ?? [],
        qa_status: 'passed',
        review_status: 'approved',
        // Email B/C → 'approved_to_send' (a Gmail draft awaits the operator's send). Social and Phase A → 'not_sent':
        // there's no Gmail draft to send, and a social draft must NOT count as an approved social draft (that gate
        // is for Touch-1 ignition) — the board post is its delivery surface.
        send_status: emailStaging ? 'approved_to_send' : 'not_sent',
      });
    } catch (e) {
      return await held(`[${d.contactId}] follow-up persist failed — NOT advancing: ${errMsg(e)}`);
    }
    if (staging && isEmail) {
      const holdReason = await stageFollowupDraft(
        { draftId: persisted.id, alreadyStaged: persisted.gmailDraftId, contactId: d.contactId, to, body: dr.body, variantId: dr.variantId, emailCap: ctx.config.emailCapPerRolling7Days, perDay: ctx.config.emailDraftsPerDayMax, capEnabled: ctx.config.emailStagingCapEnabled, thread: thread!, cap },
        gaps,
      );
      if (holdReason) return await held(holdReason);
      stagedCount++;
    }

    // 5.5) Log THIS follow-up touch to ab_log. Touch-1 logs every staged message in stage.ts; without a row
    //      per follow-up, gtm_hook_performance would never see Touch-2/3 hooks, and a reply earned by a
    //      follow-up's fresh hook would be credited to the Touch-1 row. Reached only AFTER the touch is durable: email B/C after stageFollowupDraft succeeded (a
    //      hold returned above), social/Phase-A after the persist. The SUBJECT is stored STRIPPED ("X", not the
    //      threaded "Re: X") so intake's reconcileEmailReplyOutcome — which matches on stripReplyPrefix(reply) —
    //      credits THIS touch: it and Touch-1 share subject "X", and the reconciler's staged_at-desc pick lands
    //      on the most-recent (this) row. RESCAN-SAFE: abLogTouchExists guards on (contact,channel,touch,variant)
    //      so a crash re-processing an alreadyStaged touch never double-logs. Best-effort like stage.ts — a
    //      failed write is a measurement gap, never a hold (the email/social already went out/staged).
    try {
      const abSubject = isEmail ? stripReplyPrefix(subject ?? '') || null : null;
      const exists = await abLogTouchExists({ contactId: d.contactId, channel: dr.channel, touchNumber, variantId: dr.variantId });
      if (!exists) {
        await appendAbLog({
          contact_id: d.contactId,
          run_id: ctx.runId,
          channel: dr.channel,
          hook_id: dr.hookId,
          variant_id: dr.variantId,
          subject: abSubject,
          is_followup: true,
          touch_number: touchNumber,
          // sent_at stays NULL here (staging ≠ send). intake's send reconciliation stamps it on the operator's
          // real send (email) / declared social send (migration 0022), same identity keys — see stampAbLogSentFromDrafts.
        });
      }
    } catch (e) {
      gaps.push(`[${d.contactId}] follow-up ab_log write failed (touch ${touchNumber} — hook learning gap, not a hold): ${errMsg(e)}`);
    }
  }

  // 6) Advance the cadence clock (CAS — idempotent; a re-run that already advanced is a 0-row no-op). The new
  //    hook joins the per-contact ledger so the NEXT touch excludes it too. Reaching max_touches → 'exhausted'.
  //    Phase A: emit-based clock (now + cadence) to exercise the loop with no sends. Phase B/C: CLEAR the clock
  //    (null) — the next cadence anchors on the operator's REAL send of THIS staged draft (intake re-anchors). See the
  //    file header (NO SKIPPED TOUCH): a null due-date keeps the sequence waiting until that send.
  const newHooks = [...new Set([...d.hooksUsed, ...passed.map((dr) => dr.hookId)])];
  // Email staging (B/C) clears the clock (null) so the NEXT touch re-anchors on the operator's detected send.
  // Social (no detectable send) and Phase A both advance on the EMIT clock (now + cadence) so the sequence
  // keeps pacing on its own; without this a social campaign would stall forever on a null due-date.
  const nextDueAt = emailStaging ? null : new Date(Date.parse(ctx.nowIso) + cadenceDays * 86400_000).toISOString();
  try {
    const advanced = await advanceCampaignTouch({
      contactId: d.contactId,
      fromTouchNumber: d.touchNumber,
      hooksUsed: newHooks,
      nextTouchDueAt: nextDueAt,
      maxTouches: d.maxTouches,
    });
    if (advanced === 0) {
      gaps.push(`[${d.contactId}] advance was a no-op (already advanced this window) — skipped`);
      return skipped();
    }
  } catch (e) {
    return await held(`[${d.contactId}] advance failed: ${errMsg(e)}`);
  }
  process.stderr.write(`  ↻ ${d.contactId} → Touch ${touchNumber} ${isSocial ? `posted to board (${d.channel}, send by hand)` : staging ? 'staged (threaded, no send)' : 'generated (Phase A dry-run)'}\n`);

  // 7) Board surfacing — Phase B/C only. A follow-up was just STAGED to Gmail + the clock
  //    advanced; write it onto the Linear card and bump priority so it floats to the right spot in In Sequence.
  //    Phase A stages nothing and the card isn't In Sequence (intake only moves it there on a real send), so it
  //    has nothing to surface. Done AFTER the advance (and never in dry-run — that returned at step 4.5), so a
  //    Linear failure is purely a board gap — the touch is already staged + advanced.
  //    Social ALSO posts here (it's the only delivery surface — the copy lives on the card, never in Gmail).
  if (staging || isSocial) {
    const postDraft = (isSocial ? passed.find((dr) => dr.channel !== 'email') : passed.find((dr) => dr.channel === 'email')) ?? passed[0]!;
    await postFollowupToBoard(
      coordinator,
      {
        contactId: d.contactId,
        touchNumber,
        maxTouches: d.maxTouches,
        hookId: postDraft.hookId,
        subject: isSocial ? null : thread!.subject,
        body: postDraft.body,
        exhausts: touchNumber >= d.maxTouches,
        cadenceDays,
        channel: d.channel,
      },
      gaps,
    );
  }
  return { disposition: 'advanced', staged: stagedCount, channel: d.channel };
}

export async function runFollowups(config: Config, opts: { limit?: number; dryRun?: boolean } = {}): Promise<FollowupsSummary> {
  assertAgentAuth();
  const gaps: string[] = [];
  const staging = config.rolloutPhase !== 'A';
  const dryRun = opts.dryRun === true;

  // Board surfacing: the scheduler posts each staged follow-up onto its Linear card + bumps priority.
  // init() (idempotent ensure-states/labels) ONLY when we'll actually post — Phase B/C, non-dry-run. A Phase-A
  // run (stages nothing) and --dry-run (writes nothing) never touch Linear; a missing LINEAR_API_KEY no-ops.
  const coordinator = new Coordinator(config);
  if (staging && !dryRun) await coordinator.init();

  const nowIso = new Date().toISOString();
  const idempotencyKey = buildIdempotencyKey(nowIso, 'campaign');
  // --dry-run opens NO run_state row (zero writes). The sentinel runId is never used for a real write because
  // the dry-run path returns before persist/advance, and follow-up generation spends no Apollo credit.
  const runId = dryRun ? 'dry-run' : (await openRunState({ idempotencyKey, triggerSource: 'campaign', phase: config.rolloutPhase })).id;

  // Learned context (mirrors intake.ts) — the follow-up Drafter + QA read ctx.learnings / apolloPlaybook /
  // hookPerformance / recentMemory (draft.ts, qa.ts). Loading them here is what makes operator COACHING and
  // proven-hook data reach the ONLY path that mints drafts onto live prospect threads; without it a coached
  // mistake could be repeated verbatim in Touch-2+. All reads (safe in --dry-run) and best-effort → each
  // failure is a gap, never a throw, so a missing learnings row degrades to the prior null-context behavior.
  let learnings: LearningsDoc | null = null;
  try {
    const l = await getActiveLearnings();
    learnings = l ? { version: l.version, content: l.content, summary: l.summary } : null;
  } catch (e) {
    gaps.push(`learnings load failed: ${errMsg(e)}`);
  }
  let apolloPlaybook: PlaybookDoc | null = null;
  try {
    const p = await getActivePlaybook();
    apolloPlaybook = p ? { version: p.version, content: p.content, summary: p.summary } : null;
  } catch (e) {
    gaps.push(`apollo playbook load failed: ${errMsg(e)}`);
  }
  let hookPerformance: HookPerformanceRow[] = [];
  try {
    hookPerformance = await getHookPerformance();
  } catch (e) {
    gaps.push(`hook performance load failed: ${errMsg(e)}`);
  }
  let recentMemory: RunMemoryEntry[] = [];
  try {
    recentMemory = await getRecentRunMemory(3);
  } catch (e) {
    gaps.push(`run memory load failed: ${errMsg(e)}`);
  }

  const ctx: RunContext = {
    runId,
    idempotencyKey,
    config,
    phaseFlag: config.rolloutPhase,
    triggerSource: 'campaign',
    nowIso,
    learnings,
    apolloPlaybook,
    salesRoundupTranscripts: null, // followups don't re-qualify, so the AE never reads this here
    recentMemory,
    hookPerformance,
    conversionByTier: [], // qualify-only signal; the follow-up Drafter/QA never read it (no re-qualify here)
    // --dry-run zeroes the per-run Apollo budget (mirrors calibration.ts): generation still runs (free
    // People Search + WebSearch), but every credit reserve() is refused so confirm()→recordCreditSpend can
    // never INSERT into apollo_credit_ledger. This is the LAST write reachable in dry-run (the agents spend
    // during generation, before the persist/stage early-return) — zeroing it keeps "writes nothing" honest.
    creditAccountant: new CreditAccountant(runId, dryRun ? 0 : config.apolloRunCreditBudget, config.apolloMonthlyCreditBudget),
    tokens: new TokenAccountant(),
    emailBudgetRemaining: config.emailCapPerRolling7Days,
    runLog: [],
    exhaustionLedger: [],
    qaRescuedCount: 0, // tracked for parity; the follow-ups cron builds no Morning Brief, so nothing reads it here.
    recentDraftEdits: [], // Analyst brief input only; the follow-ups cron builds no brief.
  };

  // Cap budget — follow-ups draw from the SAME shared email caps: the SMALLER of the rolling-7d headroom
  // and the calendar-day per-day sub-cap, so net-new (the nightly run / approvals) and follow-ups can't jointly
  // blow either. Fail CLOSED: a cap-read error yields 0 budget (generate nothing).
  let budget = 0;
  try {
    budget = Math.max(0, await getEmailStagingBudget(config.emailCapPerRolling7Days, config.emailDraftsPerDayMax, config.emailStagingCapEnabled));
  } catch (e) {
    gaps.push(`cap read failed — 0 follow-up budget (fail-closed): ${errMsg(e)}`);
  }
  // --limit N: cap how many follow-ups stage per run for a one-draft-at-a-time pilot rollout. The cap is
  // still the hard ceiling — this only narrows it further. Applied to the due-query limit so
  // the slowest cron does the least work; in Phase A it just bounds the dry-run. (Each due campaign yields one
  // email touch — draftFollowup forces a single variant — so limiting campaigns == limiting drafts.)
  const limit = opts.limit != null && Number.isFinite(opts.limit) ? Math.max(0, Math.floor(opts.limit)) : null;
  const effectiveBudget = limit != null ? Math.min(budget, limit) : budget;

  // In-run cap reservation (the HARD in-run cap bound under concurrency; `budget` is the dual-cap min above).
  // Two layers guarantee neither cap can be blown WITHIN a run even with pipelineConcurrency workers:
  // (1) getDueCampaigns is limited to effectiveBudget, so due.length ≤ budget; (2) every stage must reserve() a
  // slot from this `budget`-sized pool — a synchronous, race-free decrement — so the total minted this run is
  // ≤ budget regardless of worker interleaving or how many drafts a touch yields. (Cross-cron contention stays
  // best-effort via the per-stage getEmailStagingBudget re-read; staging-time accounting is conservative.)
  const cap = makeCapReservation(budget);

  let due: DueCampaign[] = [];
  if (effectiveBudget <= 0) {
    gaps.push(budget <= 0 ? 'no follow-up budget this run (email cap reached — 7d or per-day)' : `--limit ${limit}: 0 follow-ups staged this run`);
  } else {
    try {
      due = await getDueCampaigns(nowIso, effectiveBudget);
    } catch (e) {
      gaps.push(`due-query failed: ${errMsg(e)}`);
    }
  }

  const label = dryRun ? `DRY RUN (Phase ${config.rolloutPhase}, no writes)` : staging ? `Phase ${config.rolloutPhase} staging` : 'Phase A dry-run';
  process.stderr.write(`\nGTM Engine follow-ups — ${label} — ${due.length} due (${config.emailStagingCapEnabled ? `cap budget ${budget}` : 'cap off'}${limit != null ? `, --limit ${limit}` : ''})\n`);
  const results = await mapPool(due, config.pipelineConcurrency, (d) => processOneFollowup(ctx, d, gaps, cap, dryRun, coordinator));
  const count = (x: Disposition) => results.filter((r) => r.disposition === x).length;

  const allGaps = [...gaps, ...ctx.runLog.map((g) => `[${g.phase}] ${g.message}`), ...coordinator.gaps.map((g) => `[${g.phase}] ${g.message}`)];
  // Advanced social (LinkedIn/X) touches, split by channel for run_state. An advanced social touch posts
  // to the board (no Gmail draft), so it's NOT in `staged` (the Gmail count); count it separately here.
  const advancedOn = (ch: string) => results.filter((r) => r.disposition === 'advanced' && r.channel === ch).length;
  const linkedinPosted = advancedOn('linkedin');
  const xPosted = advancedOn('x');
  const summary: FollowupsSummary = {
    due: due.length,
    advanced: count('advanced'),
    staged: results.reduce((s, r) => s + r.staged, 0),
    socialPosted: linkedinPosted + xPosted,
    planned: count('planned'),
    held: count('held'),
    skipped: count('skipped'),
    qaRescuedByRevision: ctx.qaRescuedCount,
    dryRun,
    plans: results.map((r) => r.plan).filter((p): p is PlanEntry => Boolean(p)),
    gaps: allGaps,
    markdown: '',
  };
  summary.markdown = renderMarkdown(summary, config.rolloutPhase);

  // --dry-run closes NO run_state row (it opened none) — symmetric with the open guard above; zero writes.
  if (!dryRun) {
    try {
      await closeRunState(runId, {
        status: allGaps.length ? 'partial' : 'completed',
        qualifiedCount: summary.advanced,
        qualifiedByTier: { A: 0, B: 0, C: 0, D: 0 },
        emailDraftsStaged: summary.staged,
        linkedinStaged: linkedinPosted,
        xStaged: xPosted,
        creditsSpent: ctx.creditAccountant.spentThisRun,
        errors: [],
        gaps: allGaps.join('\n'),
      });
    } catch (e) {
      summary.gaps.push(`close run_state failed: ${errMsg(e)}`);
    }
    // Observability: the follow-ups generation (Drafter + QA per due campaign) reports Claude
    // usage into ctx.tokens via the wired sinks — persist it as its own run_metrics row (trigger_source
    // 'campaign' distinguishes it from the nightly), so the dashboard counts follow-up tokens too. Best-
    // effort, like closeRunState; dry-run stays zero-write (inside the !dryRun guard).
    try {
      const tm = ctx.tokens.toMetrics();
      await insertRunMetrics({
        runId,
        runDate: nowIso.slice(0, 10),
        triggerSource: ctx.triggerSource,
        phase: ctx.phaseFlag,
        startedAtIso: nowIso,
        finishedAtIso: new Date().toISOString(),
        tokens: tm.totals,
        tokensByPhase: tm.byPhase,
        tokensByAgent: tm.byAgent,
        qualifiedCount: summary.advanced,
        qualifiedByTier: { A: 0, B: 0, C: 0, D: 0 },
        apolloCredits: ctx.creditAccountant.spentThisRun,
        gapsCount: allGaps.length,
      });
    } catch (e) {
      summary.gaps.push(`run_metrics insert failed: ${errMsg(e)}`);
    }
  }
  return summary;
}

function renderMarkdown(s: FollowupsSummary, phase: 'A' | 'B' | 'C'): string {
  const L: string[] = [];
  L.push(`# Follow-ups — ${new Date().toISOString().slice(0, 10)}${s.dryRun ? ' (DRY RUN)' : ''}`);
  L.push('');
  if (s.dryRun) {
    L.push(`- **DRY RUN** — Due: **${s.due}** · Would stage: **${s.planned}** · Held: ${s.held} · Skipped: ${s.skipped} · Gaps: ${s.gaps.length}`);
    L.push('');
    L.push('> **Nothing was written or sent** — no Gmail draft, no cap debit, no `drafts`/`campaign_state`/`run_state` write. A rehearsal of the real Phase-B path against live data.');
    L.push('>');
    L.push('> _"Would stage" reflects the run-start plan; the real run re-checks staging conditions (thread state, per-lead readiness, and — only if the email staging cap is enabled — the ≤7d/≤per-day caps) at stage time, so the final staged set may differ._');
    for (const p of s.plans) {
      L.push('');
      L.push(`### ${p.contactId} → Touch ${p.touchNumber}${p.exhausts ? ' _(final touch — re-engagement options follow once sent + cadence elapses)_' : ''}`);
      L.push(`- **To:** \`${p.recipient}\``);
      L.push(`- **Subject:** ${p.subject ? `\`${p.subject}\`` : '_(none)_'}`);
      L.push(`- **Threaded under:** \`${p.threadId ?? '—'}\` · **In-Reply-To:** \`${p.inReplyTo ?? '—'}\``);
      L.push(`- **Clock would become:** ${p.nextDue ?? '`null` — awaits your manual send (re-anchored then)'}`);
      L.push(`- **Body preview:** ${p.bodyPreview.replace(/\s+/g, ' ').trim()}…`);
    }
    if (s.gaps.length) {
      L.push('');
      L.push('<details><summary>Gaps</summary>');
      L.push('');
      for (const g of s.gaps) L.push(`- ${g}`);
      L.push('</details>');
    }
    return L.join('\n');
  }
  L.push(`- Due: **${s.due}** · Advanced: **${s.advanced}** · Staged: **${s.staged}**${s.socialPosted ? ` · LinkedIn/X posted: **${s.socialPosted}**` : ''}${s.qaRescuedByRevision ? ` · QA rescued via revision: **${s.qaRescuedByRevision}**` : ''} · Held: ${s.held} · Skipped: ${s.skipped} · Gaps: ${s.gaps.length}`);
  if (s.gaps.length) {
    L.push('');
    L.push('<details><summary>Gaps</summary>');
    L.push('');
    for (const g of s.gaps) L.push(`- ${g}`);
    L.push('</details>');
  }
  L.push('');
  L.push(
    phase === 'A'
      ? '_Phase-A dry-run: follow-up drafts generated + the cadence clock advanced; nothing staged or sent._'
      : `_Phase-${phase}: ${s.staged} follow-up draft(s) staged (threaded) in your review inbox — send by hand (never auto-sent). The cadence re-anchors on your send._`,
  );
  return L.join('\n');
}
