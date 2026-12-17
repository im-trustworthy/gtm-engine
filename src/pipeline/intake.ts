// Nightly step: Intake (PM-owned, no subagent).
//
// Loads the active learnings doc, computes the rolling email budget ONCE (the cap source of
// truth), reconciles Gmail (degrades if Google deferred), and pulls Linear intake tickets
// (the signal report; note-if-missing). Deterministic — no agent call.

import type { RunContext, IntakeResult, GapEntry, IntakeTicketRef, LearningsDoc, PlaybookDoc, RunMemoryEntry, HookPerformanceRow, TierConversionRow, DraftEditEvent } from './types';
import type { Coordinator } from '../orchestrator/coordinator';
import { gap, errMsg, remainingEmailBudget } from './util';
import { getActiveLearnings, getActivePlaybook, getHookPerformance, getConversionByTier, getRollingEmailCount, getRecentRunMemory, findContactIdByEmail, findContactByThreadId, reconcileEmailReplyOutcome, markEmailDraftSentReturning, stampAbLogSentFromDrafts, hasApprovedEmailDraftForContact, advanceLifecycleStage, igniteOrAnchorCampaign, stopCampaign, getContactTicketId, markContactEmailBounced, insertDraftEdit, getRecentDraftEdits } from '../integrations/supabase';
import { listIntakeTickets } from '../integrations/linear';
import { listSentSince, listRepliesSince, stripReplyPrefix, isNonHumanReply, isBounceReply, getMessageBody, type ReplyMessage, type SentMessage } from '../integrations/gmail';
import { isNormalizedIdentical } from './edit-normalize';
import { loadMeetingTranscripts } from '../integrations/drive';

// Medium priority — a sent card waiting out the cadence gap sits in the middle of In Sequence (no action owed).
const PRIORITY_MEDIUM = 3;

export async function intake(ctx: RunContext, coordinator: Coordinator): Promise<IntakeResult> {
  const gaps: GapEntry[] = [];

  let learnings: LearningsDoc | null = null;
  try {
    const l = await getActiveLearnings();
    learnings = l ? { version: l.version, content: l.content, summary: l.summary } : null;
  } catch (e) {
    gaps.push(gap('intake', `learnings load failed: ${errMsg(e)}`));
  }

  // Active Apollo playbook (calibration expertise) injected into every agent. Best-effort → null.
  let apolloPlaybook: PlaybookDoc | null = null;
  try {
    const p = await getActivePlaybook();
    apolloPlaybook = p ? { version: p.version, content: p.content, summary: p.summary } : null;
  } catch (e) {
    gaps.push(gap('intake', `apollo playbook load failed: ${errMsg(e)}`));
  }

  // Sales-meeting notes (Drive) — week-over-week CONTEXT for the AE. Gated OFF by default; loaded
  // once here so it's read synchronously in qualifySegment (never per-segment). loadMeetingTranscripts never
  // throws (returns null on any Drive/auth error), but guard defensively and note a gap if it ever does.
  let meetingTranscripts: string | null = null;
  if (ctx.config.driveTranscriptsEnabled) {
    try {
      meetingTranscripts = await loadMeetingTranscripts({
        phrase1: ctx.config.driveTranscriptsTitleQuery,
        phrase2: ctx.config.driveTranscriptsTitleQuery2,
        maxDocs: ctx.config.driveTranscriptsMaxDocs,
        maxCharsPerDoc: ctx.config.driveTranscriptsMaxCharsPerDoc,
        maxCharsTotal: ctx.config.driveTranscriptsMaxCharsTotal,
      });
    } catch (e) {
      gaps.push(gap('intake', `meeting transcripts load failed: ${errMsg(e)}`));
    }
  }

  // Outcome learning: ranked hook + per-tier reply rates from ab_log. Best-effort → empty. Baseline
  // (all no_reply) today; real signal once Gmail flips outcomes. The Analyst writes these into learnings;
  // the AE/Drafter use them to prefer proven hooks.
  let hookPerformance: HookPerformanceRow[] = [];
  let conversionByTier: TierConversionRow[] = [];
  try {
    hookPerformance = await getHookPerformance();
    conversionByTier = await getConversionByTier();
  } catch (e) {
    gaps.push(gap('intake', `outcome stats load failed: ${errMsg(e)}`));
  }

  let emailBudgetRemaining = ctx.config.emailCapPerRolling7Days;
  try {
    emailBudgetRemaining = remainingEmailBudget(ctx.config.emailCapPerRolling7Days, await getRollingEmailCount(7));
  } catch (e) {
    gaps.push(gap('intake', `email budget compute failed: ${errMsg(e)}`));
  }

  // Prior-run working memory — lets the SDR converge away from repeats. Best-effort.
  let recentMemory: RunMemoryEntry[] = [];
  try {
    recentMemory = await getRecentRunMemory(3);
  } catch (e) {
    gaps.push(gap('intake', `run memory load failed: ${errMsg(e)}`));
  }

  // Gmail reconciliation (PM only) — degrade gracefully if Google auth is deferred.
  const since = new Date(Date.now() - 7 * 86400_000).toISOString();
  let sendsDetected = 0;
  let repliesDetected = 0;
  let sendsReconciled = 0;
  let sent: SentMessage[] = [];
  let replies: ReplyMessage[] = [];
  try {
    sent = await listSentSince(since);
    sendsDetected = sent.length;
    replies = await listRepliesSince(since);
    repliesDetected = replies.length;
  } catch (e) {
    gaps.push(gap('intake', `gmail reconciliation skipped: ${errMsg(e)}`));
  }

  // ORDER MATTERS: reconcile SENDS first, then REPLIES. If a Touch-1 send and a fast reply are both
  // first detected in the SAME run, the send loop ignites the sequence and the reply loop below immediately
  // STOPS it — so a replied contact is never left with an active sequence (a stop running before the ignite
  // would find no row and no-op). The lifecycle advance is monotonic, so 'sent' then 'replied' still lands
  // on 'replied'.

  // Reconcile the operator's ACTUAL sends → drafts.send_status='sent' + ignite the cadence clock.
  // Read-only detection; NO send path is added. Map sent → contact, then flip that contact's
  // approved_to_send email draft whose subject matches the sent message (a sent Gmail message doesn't expose
  // the originating draft id, so contact+subject is the match key). Idempotent: a draft already 'sent' won't
  // re-flip, so the nightly 7-day rescan never double-counts. Dormant in Phase A (listSentSince throws →
  // `sent` is empty). Sends with an edited subject, or to addresses not on a contact, aren't reconciled.
  if (sent.length > 0) {
    for (const msg of sent) {
      try {
        // Thread-first send-detection (works in Phase B, where work_email is null): match the sent
        // message to its contact via the thread its staged draft minted (drafts.gmail_thread_id), then
        // fall back to the recipient work_email (manual sends / threads with no stored thread id).
        const contactId = (await findContactByThreadId(msg.threadId)) ?? (await findContactIdByEmail(msg.to));
        if (contactId) {
          const flip = await markEmailDraftSentReturning(contactId, msg.subject, msg.sentAt);
          const n = flip.n;
          sendsReconciled += n;
          // Sent axis (migration 0022) — project the draft flip onto ab_log.sent_at so hook rates key on the SENT
          // denominator (a never-sent draft no longer drags a hook down like a sent-but-ignored one).
          // Best-effort + ISOLATED: a missed stamp only understates total_sent (safe) — never blocks the send.
          if (n > 0) {
            try {
              await stampAbLogSentFromDrafts(contactId, 'email');
            } catch (e) {
              gaps.push(gap('intake', `ab_log sent_at stamp failed (${contactId}): ${errMsg(e)}`));
            }
          }
          // Edit mining (flag GTM_EDIT_MINING, default off): diff the staged body against what actually
          // went out and persist the event. Best-effort + ISOLATED (the stampAbLogSentFromDrafts pattern) —
          // a failure loses one edit event, never the send reconciliation. Zero Gmail calls when the flag is
          // off or nothing flipped. A/B ambiguity guard: when 2+ same-subject variants were approved, the
          // flipped row is a deterministic pick, possibly not the variant actually sent — a diff would read
          // variant A's staged body against variant B's sent body as a whole-body false "edit"; skip + note.
          if (n > 0 && ctx.config.editMiningEnabled && flip.draft) {
            try {
              if (flip.ambiguous) {
                gaps.push(gap('intake', `edit mining skipped (${contactId}): 2+ same-subject approved variants — staged side ambiguous`));
              } else {
                const sentBody = (await getMessageBody(msg.id)).body;
                if (!sentBody.trim()) {
                  // No decodable text part ⇒ diffing against '' would record a garbage whole-body
                  // "edit" and feed the Analyst noise. Skip + note.
                  gaps.push(gap('intake', `edit mining skipped (${contactId}): sent message ${msg.id} had no decodable body`));
                } else {
                  await insertDraftEdit({
                    draftId: flip.draft.id,
                    contactId,
                    gmailMessageId: msg.id,
                    stagedSubject: flip.draft.subject,
                    sentSubject: msg.subject,
                    stagedBody: flip.draft.body,
                    sentBody,
                    // The operator's name marks where their Gmail signature starts on the sent side.
                    normalizedIdentical: isNormalizedIdentical(flip.draft.body, sentBody, { signatureNames: [ctx.config.operatorName] }),
                  });
                }
              }
            } catch (e) {
              gaps.push(gap('intake', `edit mining failed (${contactId}): ${errMsg(e)}`));
            }
          }
          // Track the operator's MANUAL Touch-1 even when no staged draft matched
          // by SUBJECT (they sent the prepared draft with an edited subject, or composed fresh → markEmailDraftSent
          // returns 0). Ignite when the send flipped a staged draft (n>0) OR the contact still has an
          // approved_to_send email draft — i.e. the pipeline PREPARED this outreach. A contact with NO prepared
          // draft is still ignored, so a non-outreach email never spuriously ignites. igniteOrAnchorCampaign is
          // insert-once + never reopens a terminal/stopped sequence, so igniting on a manual send is safe.
          const isPreparedTouch = n > 0 || (await hasApprovedEmailDraftForContact(contactId));
          if (isPreparedTouch) {
            // Ignition — a detected Touch-N send starts/re-anchors the cadence clock on the
            // operator's MANUAL send (next_touch_due_at = sentAt + cadenceDays). Best-effort: a campaign-state
            // write failure logs a gap but never blocks send reconciliation.
            let ignited = false;
            let anchored = false; // the clock was set/re-anchored (vs a no-op on a terminal/stopped/re-seen send)
            let cadenceDays = ctx.config.cadenceDays; // the EFFECTIVE per-lead cadence, for the board post
            try {
              ({ ignited, anchored, cadenceDays } = await igniteOrAnchorCampaign({
                contactId,
                sentAt: msg.sentAt,
                cadenceDays: ctx.config.cadenceDays,
                maxTouches: ctx.config.followupMaxTouches,
                gmailThreadId: msg.threadId,
              }));
            } catch (e) {
              gaps.push(gap('intake', `campaign ignition failed (${contactId}): ${errMsg(e)}`));
            }
            // CRM funnel (monotonic): an email went out → advance to 'sent' on a matched draft (n>0) OR a fresh
            // ignition (the manual Touch-1). A no-op ignite on a terminal/stopped contact (n=0 && !ignited) does not.
            if (n > 0 || ignited) await advanceLifecycleStage(contactId, 'sent');
            // Board move. Best-effort + ISOLATED: a Linear failure never blocks reconciliation/ignition.
            // `ignited` ⇒ a Touch-1 just entered the sequence (incl. a hand-sent manual Touch-1) → move the card
            // Staged→In Sequence, drop to Medium (waiting out the cadence), post the start. A follow-up send that
            // re-anchored an active sequence (n>0, OR a manual edited-subject touch with `anchored`, not ignited)
            // settled a due card → clear `follow-up-due` + Medium (it sinks back down). A terminal/stopped no-op
            // (!anchored) touches nothing.
            try {
              const issueId = (await getContactTicketId(contactId))?.linearIssueId;
              if (issueId && ignited) {
                await coordinator.transition(issueId, 'In Sequence');
                await coordinator.setPriority(issueId, PRIORITY_MEDIUM);
                const dueIso = new Date(Date.parse(msg.sentAt) + cadenceDays * 86400_000).toISOString();
                await coordinator.postWork(
                  issueId,
                  'PM — Sequence started',
                  `Touch 1 sent ${msg.sentAt.slice(0, 10)} · next: Touch 2 ~${dueIso.slice(0, 10)} (cadence ${cadenceDays}d). Send each follow-up when it floats to the top of **In Sequence**.`,
                );
              } else if (issueId && (n > 0 || anchored)) {
                await coordinator.setPriority(issueId, PRIORITY_MEDIUM);
                await coordinator.removeLabel(issueId, 'follow-up-due');
                // The send also clears a stalled-clock flag if one was raised (a touch that sat
                // past the 48h grace got `awaiting-send`); now that it's sent, the clock re-anchors, so drop it.
                await coordinator.removeLabel(issueId, 'awaiting-send');
              }
            } catch (e) {
              gaps.push(gap('intake', `board move (send) failed (${contactId}): ${errMsg(e)}`));
            }
          }
        }
      } catch (e) {
        gaps.push(gap('intake', `send→draft reconciliation failed (thread ${msg.threadId}): ${errMsg(e)}`));
      }
    }
    if (sendsReconciled > 0) gaps.push(gap('intake', `reconciled ${sendsReconciled} draft(s) → sent from ${sent.length} detected send(s)`));
  }

  // Reconcile detected replies → STOP the sequence (the safety crux) + ab_log outcome.
  // Phase-A-dormant (listRepliesSince throws → `replies` empty). Map each reply's sender to a known contact.
  if (replies.length > 0) {
    let outcomesUpdated = 0;
    for (const reply of replies) {
      // Non-human traffic must NOT hit the stop-on-reply path below: bounces and
      // auto-acks legitimately thread onto a conversation we minted, so the thread-first match would stop a
      // live sequence and (worse) count it as a WIN. Two sub-cases, split by isBounceReply:
      //   • a DELIVERY BOUNCE is acted on — the address is dead, so mark the contact, stop the clock (no
      //     more touches staged to a dead address), and flag the card for the operator same-day;
      //   • any other auto-reply (out-of-office etc.) stays a pure skip — the human is merely away.
      if (isNonHumanReply(reply)) {
        if (isBounceReply(reply)) {
          try {
            // Thread-match ONLY: a DSN arrives on the thread of OUR sent message; its From is the daemon, so
            // the email fallback would be meaningless. An unmatched thread (a bounce for non-pipeline mail
            // in the same mailbox) is ignored with a gap.
            const contactId = await findContactByThreadId(reply.threadId);
            if (contactId) {
              // First-detection gate: the 7-day rescan re-sees the same DSN every run; only the run that
              // NEWLY marks the contact posts to the board (mirrors the stopped>0 gate on the Replied move).
              const newlyMarked = await markContactEmailBounced(contactId);
              let stopped = 0;
              try {
                stopped = await stopCampaign(contactId, 'stopped_bounce', `delivery bounce: ${reply.subject.slice(0, 120)}`);
              } catch (e) {
                gaps.push(gap('intake', `campaign stop-on-bounce failed (${contactId}): ${errMsg(e)}`));
              }
              if (newlyMarked > 0) {
                try {
                  const issueId = (await getContactTicketId(contactId))?.linearIssueId;
                  if (issueId) {
                    await coordinator.addLabel(issueId, 'bounced');
                    await coordinator.clearHold(issueId); // the sequence is stopped (dead address) — drop any stale `follow-up-held`
                    await coordinator.setPriority(issueId, 1); // Urgent — needs the operator's eyes same-day
                    await coordinator.postWork(
                      issueId,
                      'PM — Delivery bounced ⚠️',
                      `A delivery bounce came back on this contact's thread (“${reply.subject.slice(0, 120)}”). ` +
                        `The address looks dead: the sequence is stopped and no further touches will be staged to it. ` +
                        `Fix: find a working address (edit the contact / re-source a colleague via \`disp-multithread\` if the account matters), or close the lead.`,
                    );
                  }
                } catch (e) {
                  gaps.push(gap('intake', `board flag (bounce) failed (${contactId}): ${errMsg(e)}`));
                }
              }
              gaps.push(gap('intake', `delivery bounce on thread ${reply.threadId} → contact ${contactId}: email marked invalid${newlyMarked > 0 ? '' : ' (already marked)'}, sequence ${stopped > 0 ? 'stopped' : 'already stopped/none'}`));
            } else {
              gaps.push(gap('intake', `delivery bounce on thread ${reply.threadId} matched no contact — ignored`));
            }
          } catch (e) {
            gaps.push(gap('intake', `bounce handling failed (thread ${reply.threadId}): ${errMsg(e)}`));
          }
        } else {
          gaps.push(gap('intake', `skipped non-human reply on thread ${reply.threadId} (auto-reply) — not a stop signal`));
        }
        continue;
      }
      try {
        // Stop-on-reply — match the reply's THREAD first (works in Phase B with no revealed email:
        // Gmail keeps the reply on the thread our staged draft minted), then fall back to the sender's
        // work_email (the only key once Phase C reveals emails, and for replies on a thread we never staged).
        const contactId = (await findContactByThreadId(reply.threadId)) ?? (await findContactIdByEmail(reply.from));
        if (contactId) {
          // Stop-on-reply (the safety crux) — FIRST and ISOLATED: the highest-severity stop must
          // NOT be contingent on the attribution/CRM writes below (a reconcile/advance failure must never
          // leave the sequence active). ANY reply from a known contact terminates the sequence (independent
          // of ab_log attribution), clearing next_touch_due_at so no follow-up is ever owed.
          let stopped = 0;
          try {
            stopped = await stopCampaign(contactId, 'stopped_reply');
          } catch (e) {
            gaps.push(gap('intake', `campaign stop-on-reply failed (${contactId}): ${errMsg(e)}`));
          }
          // Board move — a NEWLY-stopped sequence (stopped>0 ⇒ it was active) moves the card to
          // Replied (the WIN). Gated on stopped>0 so a re-seen reply on the 7d rescan never re-moves/re-posts.
          // Best-effort + isolated: a Linear failure never blocks the attribution writes below.
          if (stopped > 0) {
            try {
              const issueId = (await getContactTicketId(contactId))?.linearIssueId;
              if (issueId) {
                await coordinator.transition(issueId, 'Replied');
                await coordinator.clearHold(issueId); // the sequence is over — a stale `follow-up-held` no longer applies
                await coordinator.postWork(issueId, 'PM — Sequence stopped (reply detected)', 'A thread-matched reply arrived — no further touches will be generated. A win toward positive/meeting.');
              }
            } catch (e) {
              gaps.push(gap('intake', `board move (reply) failed (${contactId}): ${errMsg(e)}`));
            }
          }
          // Touch-level attribution, idempotent under the 7-day rescan: reconcileEmailReplyOutcome
          // credits the subject-matched touch (no-op once credited) and falls back to the most-recent email
          // touch ONLY when the subject matches no staged touch — so a re-seen reply never smears credit.
          const n = await reconcileEmailReplyOutcome(contactId, stripReplyPrefix(reply.subject), reply.receivedAt);
          outcomesUpdated += n;
          if (n > 0) await advanceLifecycleStage(contactId, 'replied'); // CRM funnel: a reply landed (monotonic)
        }
      } catch (e) {
        gaps.push(gap('intake', `reply→ab_log reconciliation failed (thread ${reply.threadId}): ${errMsg(e)}`));
      }
    }
    if (outcomesUpdated > 0) gaps.push(gap('intake', `reconciled ${outcomesUpdated} ab_log outcome(s) from ${replies.length} repl(y/ies)`));
  }

  // Linear intake: the signal report (an intake ticket whose title contains "signal report") and ad-hoc notes.
  let signalReport: string | null = null;
  let intakeTickets: IntakeTicketRef[] = [];
  try {
    intakeTickets = await listIntakeTickets(ctx.config.linearTeamId);
    // GTM_OPERATOR_LINEAR_USERS: a ticket's description reaches the SDRs only when an operator added the
    // `intake` label and nobody else has edited it since (Coordinator.keepOperatorLabelled).
    if ((ctx.config.operatorLinearUsers ?? []).length > 0) {
      const { kept, dropped } = await coordinator.keepOperatorLabelled(intakeTickets, 'intake');
      for (const d of dropped) gaps.push(gap('intake', `intake ticket "${d.issue.title}" not read: ${d.reason}`));
      intakeTickets = kept;
    }
    signalReport = intakeTickets.find((t) => /signal report/i.test(t.title))?.body ?? null;
    if (!signalReport) gaps.push(gap('intake', 'no signal report ticket found — proceeding on Apollo and web signals'));
  } catch (e) {
    gaps.push(gap('intake', `linear intake pull skipped: ${errMsg(e)}`));
  }

  // Recent operator pre-send edits (real edits only) for the Analyst's brief input. Gated on the
  // same flag as the write path: off ⇒ no query, empty array, zero new behavior. Best-effort → empty.
  let recentDraftEdits: DraftEditEvent[] = [];
  if (ctx.config.editMiningEnabled) {
    try {
      recentDraftEdits = await getRecentDraftEdits();
    } catch (e) {
      gaps.push(gap('intake', `draft-edits load failed: ${errMsg(e)}`));
    }
  }

  return { learnings, apolloPlaybook, meetingTranscripts, hookPerformance, conversionByTier, emailBudgetRemaining, signalReport, intakeTickets, sendsDetected, repliesDetected, sendsReconciled, recentMemory, recentDraftEdits, gaps };
}
