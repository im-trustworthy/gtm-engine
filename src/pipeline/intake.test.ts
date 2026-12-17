// intake reconciliation — thread-first reply matching, campaign ignition (on send) and
// stop-on-reply (the safety crux). We run the REAL intake() loop against mocked integrations and assert
// the match ORDER, that a reply STOPS the sequence, and that a detected send IGNITES the cadence clock.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../integrations/supabase', () => ({
  getActiveLearnings: vi.fn().mockResolvedValue(null),
  getActivePlaybook: vi.fn().mockResolvedValue(null),
  getHookPerformance: vi.fn().mockResolvedValue([]),
  getConversionByTier: vi.fn().mockResolvedValue([]),
  getRollingEmailCount: vi.fn().mockResolvedValue(0),
  getRecentRunMemory: vi.fn().mockResolvedValue([]),
  findContactByThreadId: vi.fn(),
  findContactIdByEmail: vi.fn(),
  reconcileEmailReplyOutcome: vi.fn().mockResolvedValue(1),
  markEmailDraftSent: vi.fn().mockResolvedValue(0),
  markEmailDraftSentReturning: vi.fn(), // delegates to the markEmailDraftSent counter (see beforeEach)
  insertDraftEdit: vi.fn().mockResolvedValue(true),
  getRecentDraftEdits: vi.fn().mockResolvedValue([]),
  stampAbLogSentFromDrafts: vi.fn().mockResolvedValue(1),
  hasApprovedEmailDraftForContact: vi.fn().mockResolvedValue(false),
  advanceLifecycleStage: vi.fn().mockResolvedValue(1),
  igniteOrAnchorCampaign: vi.fn().mockResolvedValue({ ignited: true, cadenceDays: 6 }),
  stopCampaign: vi.fn().mockResolvedValue(1),
  getContactTicketId: vi.fn().mockResolvedValue({ linearIssueId: 'iss_1', linearIssueUrl: null }),
  markContactEmailBounced: vi.fn().mockResolvedValue(1),
}));
// Keep the real stripReplyPrefix (pure); stub only the network readers.
vi.mock('../integrations/gmail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../integrations/gmail')>()),
  listSentSince: vi.fn().mockResolvedValue([]),
  listRepliesSince: vi.fn(),
  getMessageBody: vi.fn(), // edit mining — the sent-body fetch
}));
vi.mock('../integrations/linear', () => ({ listIntakeTickets: vi.fn().mockResolvedValue([]) }));
vi.mock('../integrations/drive', () => ({ loadMeetingTranscripts: vi.fn().mockResolvedValue(null) }));

import { intake } from './intake';
import { findContactByThreadId, findContactIdByEmail, reconcileEmailReplyOutcome, advanceLifecycleStage, markEmailDraftSent, markEmailDraftSentReturning, insertDraftEdit, getRecentDraftEdits, stampAbLogSentFromDrafts, hasApprovedEmailDraftForContact, igniteOrAnchorCampaign, stopCampaign, getContactTicketId, markContactEmailBounced } from '../integrations/supabase';
import { listRepliesSince, listSentSince, getMessageBody } from '../integrations/gmail';
import { loadMeetingTranscripts } from '../integrations/drive';
import { listIntakeTickets } from '../integrations/linear';
import type { Coordinator } from '../orchestrator/coordinator';
import { makeRunContext } from '../testkit/fixtures';

// A stub Coordinator capturing the board moves intake drives on send/reply detection.
const mCoord = {
  transition: vi.fn().mockResolvedValue(undefined),
  setPriority: vi.fn().mockResolvedValue(undefined),
  postWork: vi.fn().mockResolvedValue(true),
  removeLabel: vi.fn().mockResolvedValue(true),
  addLabel: vi.fn().mockResolvedValue(true),
  clearHold: vi.fn().mockResolvedValue(true),
} as unknown as Coordinator;
const mTransition = mCoord.transition as unknown as ReturnType<typeof vi.fn>;
const mPriority = mCoord.setPriority as unknown as ReturnType<typeof vi.fn>;
const mPostWork = mCoord.postWork as unknown as ReturnType<typeof vi.fn>;
const mRemoveLabel = mCoord.removeLabel as unknown as ReturnType<typeof vi.fn>;
const mAddLabel = mCoord.addLabel as unknown as ReturnType<typeof vi.fn>;
const mClearHold = mCoord.clearHold as unknown as ReturnType<typeof vi.fn>;
const mTicketId = getContactTicketId as unknown as ReturnType<typeof vi.fn>;

const mByThread = findContactByThreadId as unknown as ReturnType<typeof vi.fn>;
const mByEmail = findContactIdByEmail as unknown as ReturnType<typeof vi.fn>;
const mReconcile = reconcileEmailReplyOutcome as unknown as ReturnType<typeof vi.fn>;
const mAdvance = advanceLifecycleStage as unknown as ReturnType<typeof vi.fn>;
const mMarkSent = markEmailDraftSent as unknown as ReturnType<typeof vi.fn>;
const mMarkSentReturning = markEmailDraftSentReturning as unknown as ReturnType<typeof vi.fn>;
const mInsertEdit = insertDraftEdit as unknown as ReturnType<typeof vi.fn>;
const mRecentEdits = getRecentDraftEdits as unknown as ReturnType<typeof vi.fn>;
const mMsgBody = getMessageBody as unknown as ReturnType<typeof vi.fn>;
const mStampSent = stampAbLogSentFromDrafts as unknown as ReturnType<typeof vi.fn>;
const mHasDraft = hasApprovedEmailDraftForContact as unknown as ReturnType<typeof vi.fn>;
const mIgnite = igniteOrAnchorCampaign as unknown as ReturnType<typeof vi.fn>;
const mStop = stopCampaign as unknown as ReturnType<typeof vi.fn>;
const mMarkBounced = markContactEmailBounced as unknown as ReturnType<typeof vi.fn>;
const mReplies = listRepliesSince as unknown as ReturnType<typeof vi.fn>;
const mSent = listSentSince as unknown as ReturnType<typeof vi.fn>;
const mDrive = loadMeetingTranscripts as unknown as ReturnType<typeof vi.fn>;

const reply = (o: Partial<{ threadId: string; from: string; subject: string }> = {}) => ({
  threadId: o.threadId ?? 'thread_abc',
  from: o.from ?? 'jordan@northwind.example',
  subject: o.subject ?? 'Re: Quick idea',
  receivedAt: '2026-06-24T12:00:00Z',
  snippet: 'sounds good',
});
const sent = (o: Partial<{ id: string; threadId: string; to: string; subject: string }> = {}) => ({
  id: o.id ?? 'msg_1', // the Gmail message id edit mining fetches the sent body with
  threadId: o.threadId ?? 'thread_abc',
  to: o.to ?? 'jordan@northwind.example',
  subject: o.subject ?? 'Quick idea',
  sentAt: '2026-06-24T09:00:00Z',
});

beforeEach(() => {
  mByThread.mockReset();
  mByEmail.mockReset();
  mReconcile.mockReset().mockResolvedValue(1);
  mAdvance.mockReset().mockResolvedValue(1);
  mMarkSent.mockReset().mockResolvedValue(0);
  // Intake calls the RETURNING variant; existing tests keep steering via mMarkSent's number, so the
  // returning mock delegates: n from mMarkSent, a canned staged draft when n>0, ambiguous=false by default
  // (tests override with mockResolvedValueOnce for the ambiguity/edit cases).
  mMarkSentReturning.mockReset().mockImplementation(async (contactId: string, subject: string, sentAt: string) => {
    const n = await (mMarkSent as unknown as (c: string, s: string, a: string) => Promise<number>)(contactId, subject, sentAt);
    return { n, draft: n > 0 ? { id: 'draft_1', subject, body: 'staged body' } : undefined, ambiguous: false };
  });
  mInsertEdit.mockReset().mockResolvedValue(true);
  mRecentEdits.mockReset().mockResolvedValue([]);
  mMsgBody.mockReset().mockResolvedValue({ id: 'm1', threadId: 't1', from: 'sam@brightwater.example', subject: 'S', date: '', body: 'staged body' });
  mStampSent.mockReset().mockResolvedValue(1);
  mHasDraft.mockReset().mockResolvedValue(false);
  mIgnite.mockReset().mockResolvedValue({ ignited: true, cadenceDays: 6 });
  mStop.mockReset().mockResolvedValue(1);
  mMarkBounced.mockReset().mockResolvedValue(1);
  mReplies.mockReset().mockResolvedValue([reply()]);
  mSent.mockReset().mockResolvedValue([]);
  mTransition.mockReset().mockResolvedValue(undefined);
  mPriority.mockReset().mockResolvedValue(undefined);
  mPostWork.mockReset().mockResolvedValue(true);
  mRemoveLabel.mockReset().mockResolvedValue(true);
  mAddLabel.mockReset().mockResolvedValue(true);
  mTicketId.mockReset().mockResolvedValue({ linearIssueId: 'iss_1', linearIssueUrl: null });
  mDrive.mockReset().mockResolvedValue(null);
});

describe('intake — meeting transcripts gate', () => {
  it('default OFF: never calls the Drive loader and leaves meetingTranscripts null', async () => {
    const res = await intake(makeRunContext(), mCoord); // driveTranscriptsEnabled defaults false
    expect(mDrive).not.toHaveBeenCalled();
    expect(res.meetingTranscripts).toBeNull();
  });

  it('enabled: loads with the configured phrases/caps and plumbs the result into IntakeResult', async () => {
    mDrive.mockResolvedValue('WEEK 42 — fintech pipeline review');
    const ctx = makeRunContext();
    ctx.config.driveTranscriptsEnabled = true;
    const res = await intake(ctx, mCoord);
    expect(mDrive).toHaveBeenCalledTimes(1);
    expect(mDrive).toHaveBeenCalledWith({
      phrase1: ctx.config.driveTranscriptsTitleQuery,
      phrase2: ctx.config.driveTranscriptsTitleQuery2,
      maxDocs: ctx.config.driveTranscriptsMaxDocs,
      maxCharsPerDoc: ctx.config.driveTranscriptsMaxCharsPerDoc,
      maxCharsTotal: ctx.config.driveTranscriptsMaxCharsTotal,
    });
    expect(res.meetingTranscripts).toBe('WEEK 42 — fintech pipeline review');
  });

  it('enabled but the loader throws: degrades to null and records a gap (never aborts intake)', async () => {
    mDrive.mockRejectedValue(new Error('drive boom'));
    const ctx = makeRunContext();
    ctx.config.driveTranscriptsEnabled = true;
    const res = await intake(ctx, mCoord);
    expect(res.meetingTranscripts).toBeNull();
    expect(res.gaps.some((g) => /meeting transcripts load failed/.test(g.message))).toBe(true);
  });
});

describe('intake reply reconciliation — thread-first, email-fallback', () => {
  it('a thread match attributes via the thread and NEVER consults the email key (works with no revealed email)', async () => {
    mByThread.mockResolvedValue('c1');
    await intake(makeRunContext(), mCoord);
    expect(mByThread).toHaveBeenCalledWith('thread_abc');
    expect(mByEmail).not.toHaveBeenCalled(); // ?? short-circuits — the blind Phase-B email lookup is skipped
    expect(mReconcile).toHaveBeenCalledWith('c1', 'Quick idea', '2026-06-24T12:00:00Z'); // Re: stripped
    expect(mAdvance).toHaveBeenCalledWith('c1', 'replied');
    expect(mStop).toHaveBeenCalledWith('c1', 'stopped_reply'); // the reply terminates the sequence
  });

  it('a thread miss falls back to the sender work_email (Phase C / replies on an unstaged thread)', async () => {
    mByThread.mockResolvedValue(null);
    mByEmail.mockResolvedValue('c2');
    await intake(makeRunContext(), mCoord);
    expect(mByThread).toHaveBeenCalledWith('thread_abc');
    expect(mByEmail).toHaveBeenCalledWith('jordan@northwind.example');
    expect(mReconcile).toHaveBeenCalledWith('c2', 'Quick idea', '2026-06-24T12:00:00Z');
    expect(mStop).toHaveBeenCalledWith('c2', 'stopped_reply');
  });

  it('a reply stops the sequence even when ab_log credits nothing (n=0) — stop is independent of attribution', async () => {
    mByThread.mockResolvedValue('c1');
    mReconcile.mockResolvedValue(0); // subject matched no staged touch → no ab_log credit
    await intake(makeRunContext(), mCoord);
    expect(mAdvance).not.toHaveBeenCalled(); // lifecycle advance is gated on n>0 (unchanged)
    expect(mStop).toHaveBeenCalledWith('c1', 'stopped_reply'); // …but the sequence still STOPS (safety)
  });

  it('neither key matches → no outcome write, no stop, no throw (a reply to a non-contact is simply ignored)', async () => {
    mByThread.mockResolvedValue(null);
    mByEmail.mockResolvedValue(null);
    const res = await intake(makeRunContext(), mCoord);
    expect(mReconcile).not.toHaveBeenCalled();
    expect(mAdvance).not.toHaveBeenCalled();
    expect(mStop).not.toHaveBeenCalled();
    expect(res.repliesDetected).toBe(1); // still counted as detected
  });

  it('a stopCampaign failure degrades to a gap — never blocks reply reconciliation', async () => {
    mByThread.mockResolvedValue('c1');
    mStop.mockRejectedValue(new Error('db down'));
    const res = await intake(makeRunContext(), mCoord);
    expect(mReconcile).toHaveBeenCalled(); // the reconcile still happened
    expect(res.gaps.some((g) => /stop-on-reply failed/i.test(g.message))).toBe(true);
  });

  it('the reply STOPS the sequence even when attribution (reconcile) throws — stop is first + isolated', async () => {
    mByThread.mockResolvedValue('c1');
    mReconcile.mockRejectedValue(new Error('ab_log down')); // attribution fails AFTER the stop already ran
    const res = await intake(makeRunContext(), mCoord);
    expect(mStop).toHaveBeenCalledWith('c1', 'stopped_reply'); // safety stop is NOT contingent on attribution
    expect(res.gaps.some((g) => /reply→ab_log reconciliation failed/i.test(g.message))).toBe(true);
  });
});

// The same-run race: a Touch-1 send and a fast reply both first detected in one run. The SEND loop must
// run before the REPLY loop so the ignite-then-stop order leaves the sequence terminal (not active).
describe('intake — same-run send + reply ends terminal (send-before-reply ordering)', () => {
  it('ignites on the send THEN stops on the reply (ignite before stop), so a replied contact is never left active', async () => {
    mByThread.mockResolvedValue('c1');
    mMarkSent.mockResolvedValue(1); // the Touch-1 staged draft flips to sent → ignition fires
    mSent.mockResolvedValue([sent()]);
    mReplies.mockResolvedValue([reply()]);
    await intake(makeRunContext(), mCoord);
    expect(mIgnite).toHaveBeenCalledWith(expect.objectContaining({ contactId: 'c1' }));
    expect(mStop).toHaveBeenCalledWith('c1', 'stopped_reply');
    // The send loop (ignite) MUST run before the reply loop (stop) so the stop sees the just-ignited active row.
    expect(mIgnite.mock.invocationCallOrder[0]!).toBeLessThan(mStop.mock.invocationCallOrder[0]!);
  });
});

// Ignition — a detected Touch-N SEND starts/re-anchors the cadence clock on the operator's
// MANUAL send, matched thread-first (works in Phase B, with no revealed email). No reply in these (the reply reader returns []).
describe('intake send reconciliation — ignites the campaign clock on a detected send', () => {
  beforeEach(() => {
    mReplies.mockResolvedValue([]); // isolate the send path
    mSent.mockResolvedValue([sent()]);
  });

  it('a thread-matched send ignites the clock with cadenceDays; never consults the email key', async () => {
    mByThread.mockResolvedValue('c1');
    mMarkSent.mockResolvedValue(1); // a staged Touch-1 draft flipped to sent
    await intake(makeRunContext(), mCoord);
    expect(mByThread).toHaveBeenCalledWith('thread_abc');
    expect(mByEmail).not.toHaveBeenCalled();
    expect(mAdvance).toHaveBeenCalledWith('c1', 'sent');
    expect(mIgnite).toHaveBeenCalledWith(
      expect.objectContaining({ contactId: 'c1', sentAt: '2026-06-24T09:00:00Z', gmailThreadId: 'thread_abc', cadenceDays: 6, maxTouches: 3 }),
    );
    // Sent axis (migration 0022) — a flipped draft (n>0) projects onto ab_log.sent_at so the hook rates key on the SENT denominator.
    expect(mStampSent).toHaveBeenCalledWith('c1', 'email');
  });

  it('n=0 AND no prepared draft → no ignition (a non-outreach email to a known contact is ignored)', async () => {
    mByThread.mockResolvedValue('c1');
    mMarkSent.mockResolvedValue(0);
    mHasDraft.mockResolvedValue(false); // the pipeline never prepared outreach for this contact
    await intake(makeRunContext(), mCoord);
    expect(mHasDraft).toHaveBeenCalledWith('c1');
    expect(mIgnite).not.toHaveBeenCalled();
    // no draft flipped (n=0) → nothing to project onto ab_log.sent_at
    expect(mStampSent).not.toHaveBeenCalled();
  });

  it('a MANUAL Touch-1 (n=0 but the contact HAS a prepared approved draft) STILL ignites + tracks', async () => {
    mByThread.mockResolvedValue('c1');
    mMarkSent.mockResolvedValue(0); // edited subject / composed fresh → no exact-subject draft flip
    mHasDraft.mockResolvedValue(true); // …but the pipeline staged a draft for this contact
    mIgnite.mockResolvedValue({ ignited: true, cadenceDays: 6 });
    await intake(makeRunContext(), mCoord);
    expect(mHasDraft).toHaveBeenCalledWith('c1');
    expect(mIgnite).toHaveBeenCalledWith(expect.objectContaining({ contactId: 'c1', sentAt: '2026-06-24T09:00:00Z', gmailThreadId: 'thread_abc' }));
    expect(mAdvance).toHaveBeenCalledWith('c1', 'sent'); // an email went out
    // …and the card surfaces in the sequence ("start tracking"): Staged→In Sequence + start post
    expect(mTransition).toHaveBeenCalledWith('iss_1', 'In Sequence');
    expect(mPostWork).toHaveBeenCalledWith('iss_1', 'PM — Sequence started', expect.any(String));
  });

  it('the prepared-draft check is SKIPPED when a draft matched by subject (n>0 short-circuits the extra query)', async () => {
    mByThread.mockResolvedValue('c1');
    mMarkSent.mockResolvedValue(1);
    await intake(makeRunContext(), mCoord);
    expect(mHasDraft).not.toHaveBeenCalled();
    expect(mIgnite).toHaveBeenCalled();
  });

  it('a manual send whose ignite NO-OPS (terminal/stopped contact: n=0, !ignited, !anchored) touches NOTHING', async () => {
    mByThread.mockResolvedValue('c1');
    mMarkSent.mockResolvedValue(0);
    mHasDraft.mockResolvedValue(true); // a stale approved draft lingers on a closed contact
    mIgnite.mockResolvedValue({ ignited: false, anchored: false, cadenceDays: 6 }); // terminal/stopped → ignite is a no-op
    await intake(makeRunContext(), mCoord);
    expect(mIgnite).toHaveBeenCalled();
    expect(mAdvance).not.toHaveBeenCalled(); // no email-went-out advance when nothing matched + nothing ignited
    expect(mTransition).not.toHaveBeenCalled(); // no board move…
    expect(mRemoveLabel).not.toHaveBeenCalled(); // …and no settle treatment on a dead card (the !anchored guard)
  });

  it('a manual EDITED-SUBJECT FOLLOW-UP (n=0, active re-anchor, anchored) settles the card — clears follow-up-due + Medium', async () => {
    mByThread.mockResolvedValue('c1');
    mMarkSent.mockResolvedValue(0); // edited subject → no exact-subject draft flip
    mHasDraft.mockResolvedValue(true); // …but the staged follow-up draft is approved_to_send
    mIgnite.mockResolvedValue({ ignited: false, anchored: true, cadenceDays: 6 }); // active touch≥1 re-anchored (not a fresh ignite)
    await intake(makeRunContext(), mCoord);
    expect(mTransition).not.toHaveBeenCalled(); // already In Sequence — don't re-move
    expect(mPriority).toHaveBeenCalledWith('iss_1', 3); // Medium — sinks back down out of the action zone
    expect(mRemoveLabel).toHaveBeenCalledWith('iss_1', 'follow-up-due'); // the stale "send owed" flag is cleared
    expect(mRemoveLabel).toHaveBeenCalledWith('iss_1', 'awaiting-send');
  });

  it('thread miss falls back to the recipient work_email for the send match', async () => {
    mByThread.mockResolvedValue(null);
    mByEmail.mockResolvedValue('c2');
    mMarkSent.mockResolvedValue(1);
    await intake(makeRunContext(), mCoord);
    expect(mByEmail).toHaveBeenCalledWith('jordan@northwind.example');
    expect(mIgnite).toHaveBeenCalledWith(expect.objectContaining({ contactId: 'c2' }));
  });

  it('an ignition failure degrades to a gap — never blocks send reconciliation', async () => {
    mByThread.mockResolvedValue('c1');
    mMarkSent.mockResolvedValue(1);
    mIgnite.mockRejectedValue(new Error('db down'));
    const res = await intake(makeRunContext(), mCoord);
    expect(mAdvance).toHaveBeenCalledWith('c1', 'sent'); // the send reconciliation still landed
    expect(res.gaps.some((g) => /ignition failed/i.test(g.message))).toBe(true);
  });
});

// Board flow — intake drives the In Sequence / Replied columns on send/reply detection.
describe('intake — board moves (In Sequence / Replied)', () => {
  it('a detected Touch-1 send (ignited) moves the card Staged→In Sequence at Medium with a start comment', async () => {
    mByThread.mockResolvedValue('c1');
    mMarkSent.mockResolvedValue(1);
    // Ignition returns the EFFECTIVE per-lead cadence (11, ≠ config 6); the board post must use IT, not config.
    mIgnite.mockResolvedValue({ ignited: true, cadenceDays: 11 });
    mSent.mockResolvedValue([sent()]); // default sentAt = 2026-06-24T09:00:00Z
    mReplies.mockResolvedValue([]);
    await intake(makeRunContext(), mCoord);
    expect(mTicketId).toHaveBeenCalledWith('c1');
    expect(mTransition).toHaveBeenCalledWith('iss_1', 'In Sequence');
    expect(mPriority).toHaveBeenCalledWith('iss_1', 3); // Medium — sent, waiting out the cadence
    expect(mPostWork).toHaveBeenCalledWith('iss_1', 'PM — Sequence started', expect.stringContaining('cadence 11d'));
    expect(mPostWork).toHaveBeenCalledWith('iss_1', 'PM — Sequence started', expect.stringContaining('Touch 2 ~2026-07-05')); // 2026-06-24 + 11d, not + 6d
    expect(mRemoveLabel).not.toHaveBeenCalled();
  });

  it('a follow-up send (re-anchor, not ignited) settles the card: Medium + clears follow-up-due, NO transition', async () => {
    mByThread.mockResolvedValue('c1');
    mMarkSent.mockResolvedValue(1);
    mIgnite.mockResolvedValue({ ignited: false, cadenceDays: 6 }); // a later touch's send re-anchors the clock
    mSent.mockResolvedValue([sent({ subject: 'Re: Quick idea' })]);
    mReplies.mockResolvedValue([]);
    await intake(makeRunContext(), mCoord);
    expect(mTransition).not.toHaveBeenCalled(); // already In Sequence — don't re-move
    expect(mPriority).toHaveBeenCalledWith('iss_1', 3);
    expect(mRemoveLabel).toHaveBeenCalledWith('iss_1', 'follow-up-due');
    // The send also clears a stalled-clock `awaiting-send` flag if one had been raised
    expect(mRemoveLabel).toHaveBeenCalledWith('iss_1', 'awaiting-send');
  });

  it('a newly-detected reply (stopped>0) moves the card to Replied with a comment', async () => {
    mByThread.mockResolvedValue('c1');
    mStop.mockResolvedValue(1); // active → stopped this run
    await intake(makeRunContext(), mCoord);
    expect(mTransition).toHaveBeenCalledWith('iss_1', 'Replied');
    expect(mPostWork).toHaveBeenCalledWith('iss_1', expect.stringContaining('reply detected'), expect.any(String));
  });

  it('a re-seen reply (already stopped, stopped=0) does NOT re-move/re-post the card (no comment spam)', async () => {
    mByThread.mockResolvedValue('c1');
    mStop.mockResolvedValue(0); // already stopped on a prior run
    await intake(makeRunContext(), mCoord);
    expect(mTransition).not.toHaveBeenCalled();
    expect(mPostWork).not.toHaveBeenCalled();
  });

  it('a board-move failure degrades to a gap — never blocks reconciliation', async () => {
    mByThread.mockResolvedValue('c1');
    mStop.mockResolvedValue(1);
    mTransition.mockRejectedValue(new Error('linear 500'));
    const res = await intake(makeRunContext(), mCoord);
    expect(mReconcile).toHaveBeenCalled(); // attribution still landed
    expect(res.gaps.some((g) => /board move \(reply\) failed/i.test(g.message))).toBe(true);
  });

  it('no Linear ticket for the contact → no board move, no throw', async () => {
    mByThread.mockResolvedValue('c1');
    mStop.mockResolvedValue(1);
    mTicketId.mockResolvedValue({ linearIssueId: null, linearIssueUrl: null });
    await intake(makeRunContext(), mCoord);
    expect(mTransition).not.toHaveBeenCalled();
  });

  it('a SEND-path board failure degrades to a gap — never blocks ignition (the send catch is separate)', async () => {
    mByThread.mockResolvedValue('c1');
    mMarkSent.mockResolvedValue(1);
    mIgnite.mockResolvedValue({ ignited: true, cadenceDays: 6 });
    mSent.mockResolvedValue([sent()]);
    mReplies.mockResolvedValue([]);
    mTransition.mockRejectedValue(new Error('linear 500'));
    const res = await intake(makeRunContext(), mCoord);
    expect(mIgnite).toHaveBeenCalled(); // ignition still landed
    expect(res.gaps.some((g) => /board move \(send\) failed/i.test(g.message))).toBe(true);
  });

  it('getContactTicketId throwing degrades to a gap, never blocks reply attribution', async () => {
    mByThread.mockResolvedValue('c1');
    mStop.mockResolvedValue(1);
    mTicketId.mockRejectedValue(new Error('db down'));
    const res = await intake(makeRunContext(), mCoord);
    expect(mReconcile).toHaveBeenCalled(); // attribution still landed
    expect(res.gaps.some((g) => /board move \(reply\) failed/i.test(g.message))).toBe(true);
  });
});

// Bounce action path (migration 0021) — a DSN on a pipeline thread marks the address dead, stops the
// clock, and flags the card ONCE; out-of-office auto-replies stay pure skips. The REAL isBounceReply /
// isNonHumanReply run here (the gmail mock spreads importOriginal), so classification is exercised end-to-end.
describe('intake — delivery bounces act (mark + stop + flag), auto-replies only skip', () => {
  const bounce = (o: Partial<{ threadId: string; from: string; subject: string }> = {}) =>
    reply({ from: 'mailer-daemon@mail.example', subject: 'Delivery Status Notification (Failure)', ...o });

  it('first detection: marks the email bounced, stops the campaign with stopped_bounce, flags the card Urgent', async () => {
    mReplies.mockResolvedValue([bounce()]);
    mByThread.mockResolvedValue('c1');

    const res = await intake(makeRunContext(), mCoord);

    expect(mMarkBounced).toHaveBeenCalledWith('c1');
    expect(mStop).toHaveBeenCalledWith('c1', 'stopped_bounce', expect.stringContaining('delivery bounce'));
    expect(mAddLabel).toHaveBeenCalledWith('iss_1', 'bounced');
    expect(mPriority).toHaveBeenCalledWith('iss_1', 1); // Urgent
    expect(mPostWork).toHaveBeenCalledWith('iss_1', expect.stringContaining('Delivery bounced'), expect.stringContaining('sequence is stopped'));
    // the human stop-on-reply path must NOT run: no Replied move, no outcome attribution
    expect(mTransition).not.toHaveBeenCalledWith('iss_1', 'Replied');
    expect(mReconcile).not.toHaveBeenCalled();
    expect(res.gaps.some((g) => /delivery bounce .*email marked invalid.*sequence stopped/i.test(g.message))).toBe(true);
  });

  it('re-seen DSN on the 7-day rescan (already marked) → no re-flag, no re-post; stop stays idempotent', async () => {
    mReplies.mockResolvedValue([bounce()]);
    mByThread.mockResolvedValue('c1');
    mMarkBounced.mockResolvedValue(0); // already marked on a prior run
    mStop.mockResolvedValue(0); // already stopped

    const res = await intake(makeRunContext(), mCoord);

    expect(mAddLabel).not.toHaveBeenCalled();
    expect(mPostWork).not.toHaveBeenCalled();
    expect(res.gaps.some((g) => /already marked/i.test(g.message))).toBe(true);
  });

  it('a bounce on a thread matching no contact is ignored with a gap (no fallback to the daemon From address)', async () => {
    mReplies.mockResolvedValue([bounce({ threadId: 'thread_zzz' })]);
    mByThread.mockResolvedValue(null);

    const res = await intake(makeRunContext(), mCoord);

    expect(mByEmail).not.toHaveBeenCalled(); // daemon From must never be email-matched
    expect(mMarkBounced).not.toHaveBeenCalled();
    expect(mStop).not.toHaveBeenCalled();
    expect(res.gaps.some((g) => /matched no contact/i.test(g.message))).toBe(true);
  });

  it('an out-of-office auto-reply stays a pure skip: no mark, no stop, no card flag', async () => {
    mReplies.mockResolvedValue([reply({ from: 'jordan@northwind.example' }) as never]);
    mReplies.mockResolvedValue([{ ...reply({ from: 'jordan@northwind.example' }), autoSubmitted: 'auto-replied' }]);

    const res = await intake(makeRunContext(), mCoord);

    expect(mMarkBounced).not.toHaveBeenCalled();
    expect(mStop).not.toHaveBeenCalled();
    expect(mAddLabel).not.toHaveBeenCalled();
    expect(res.gaps.some((g) => /skipped non-human reply/i.test(g.message))).toBe(true);
  });

  it('a stop/board failure inside bounce handling degrades to gaps — the run never throws', async () => {
    mReplies.mockResolvedValue([bounce()]);
    mByThread.mockResolvedValue('c1');
    mStop.mockRejectedValue(new Error('db down'));
    mTicketId.mockRejectedValue(new Error('linear down'));

    const res = await intake(makeRunContext(), mCoord);

    expect(mMarkBounced).toHaveBeenCalledWith('c1'); // the mark still landed
    expect(res.gaps.some((g) => /campaign stop-on-bounce failed/i.test(g.message))).toBe(true);
    expect(res.gaps.some((g) => /board flag \(bounce\) failed/i.test(g.message))).toBe(true);
  });
});

// Operator edit-diff mining (flag GTM_EDIT_MINING, default off). The send loop's edit hook must be
// INERT with the flag off (zero new Gmail calls, zero writes), and with it on must persist exactly one
// draft_edits row per reconciled send — skipping ambiguous A/B subject matches, and never letting an edit
// failure disturb send reconciliation itself.
describe('intake — edit mining', () => {
  beforeEach(() => {
    mReplies.mockResolvedValue([]); // isolate the send path
    mSent.mockResolvedValue([sent()]);
    mByThread.mockResolvedValue('c1');
  });

  it('flag OFF (default): a reconciled send triggers NO body fetch, NO edit write, NO edits load', async () => {
    mMarkSent.mockResolvedValue(1);
    const res = await intake(makeRunContext(), mCoord); // editMiningEnabled defaults false
    expect(res.sendsReconciled).toBe(1); // reconciliation itself is untouched
    expect(mMsgBody).not.toHaveBeenCalled();
    expect(mInsertEdit).not.toHaveBeenCalled();
    expect(mRecentEdits).not.toHaveBeenCalled();
    expect(res.recentDraftEdits).toEqual([]);
  });

  it('flag ON + verbatim send (wrap/signature artifacts only): one row, normalized_identical=true', async () => {
    mMarkSent.mockResolvedValue(1);
    // Same copy, but hard-wrapped + Gmail-signed — the normalizer must erase both.
    mMarkSentReturning.mockResolvedValueOnce({
      n: 1,
      draft: { id: 'draft_1', subject: 'Quick idea', body: 'Hi Jordan,\n\nNew VP of Marketing — the attribution question is exactly what we help answer.\n\nSam' },
      ambiguous: false,
    });
    mMsgBody.mockResolvedValue({
      id: 'msg_1', threadId: 't1', from: 'sam@brightwater.example', subject: 'Quick idea', date: '',
      body: 'Hi Jordan,\n\nNew VP of Marketing — the attribution question is\nexactly what we help answer.\n\nSam\n\n-- \nSam Rivera',
    });
    const ctx = makeRunContext();
    ctx.config.editMiningEnabled = true;
    await intake(ctx, mCoord);
    expect(mMsgBody).toHaveBeenCalledWith('msg_1');
    expect(mInsertEdit).toHaveBeenCalledTimes(1);
    expect(mInsertEdit).toHaveBeenCalledWith(expect.objectContaining({
      draftId: 'draft_1', contactId: 'c1', gmailMessageId: 'msg_1', normalizedIdentical: true,
    }));
  });

  it('flag ON + real edit: normalized_identical=false, both raw sides persisted', async () => {
    mMarkSent.mockResolvedValue(1);
    mMarkSentReturning.mockResolvedValueOnce({
      n: 1, draft: { id: 'draft_1', subject: 'Quick idea', body: 'staged body with the long CTA' }, ambiguous: false,
    });
    mMsgBody.mockResolvedValue({ id: 'msg_1', threadId: 't1', from: 'sam@brightwater.example', subject: 'Quick idea', date: '', body: 'shorter body they actually sent' });
    const ctx = makeRunContext();
    ctx.config.editMiningEnabled = true;
    await intake(ctx, mCoord);
    expect(mInsertEdit).toHaveBeenCalledWith(expect.objectContaining({
      normalizedIdentical: false,
      stagedBody: 'staged body with the long CTA',
      sentBody: 'shorter body they actually sent',
    }));
  });

  it('flag ON + bare-name signature: the configured operator name (GTM_OPERATOR_NAME) marks where it starts', async () => {
    mMarkSent.mockResolvedValue(1);
    mMarkSentReturning.mockResolvedValueOnce({
      n: 1, draft: { id: 'draft_1', subject: 'Quick idea', body: 'Hi Jordan,\n\nWorth a look?\n\nSam' }, ambiguous: false,
    });
    mMsgBody.mockResolvedValue({
      id: 'msg_1', threadId: 't1', from: 'sam@brightwater.example', subject: 'Quick idea', date: '',
      body: 'Hi Jordan,\n\nWorth a look?\n\nSam\n\nSam Rivera\nBrightwater Data',
    });
    const ctx = makeRunContext();
    ctx.config.editMiningEnabled = true;
    ctx.config.operatorName = 'Sam Rivera';
    await intake(ctx, mCoord);
    expect(mInsertEdit).toHaveBeenCalledWith(expect.objectContaining({ normalizedIdentical: true }));
  });

  it('flag ON + ambiguous A/B subject match: SKIPS the write (gap note), no body fetch', async () => {
    mMarkSent.mockResolvedValue(1);
    mMarkSentReturning.mockResolvedValueOnce({
      n: 1, draft: { id: 'draft_1', subject: 'Quick idea', body: 'variant A body' }, ambiguous: true,
    });
    const ctx = makeRunContext();
    ctx.config.editMiningEnabled = true;
    const res = await intake(ctx, mCoord);
    expect(mInsertEdit).not.toHaveBeenCalled();
    expect(mMsgBody).not.toHaveBeenCalled();
    expect(res.gaps.some((g) => /edit mining skipped/i.test(g.message) && /ambiguous/i.test(g.message))).toBe(true);
    expect(res.sendsReconciled).toBe(1); // the flip itself still counted
  });

  it('flag ON + no flip (n=0, edited subject / composed fresh): inert', async () => {
    mMarkSent.mockResolvedValue(0);
    const ctx = makeRunContext();
    ctx.config.editMiningEnabled = true;
    await intake(ctx, mCoord);
    expect(mMsgBody).not.toHaveBeenCalled();
    expect(mInsertEdit).not.toHaveBeenCalled();
  });

  it('flag ON + empty sent body (no decodable part): SKIPS the write (gap note)', async () => {
    mMarkSent.mockResolvedValue(1);
    mMsgBody.mockResolvedValue({ id: 'msg_1', threadId: 't1', from: 'sam@brightwater.example', subject: 'S', date: '', body: '  ' });
    const ctx = makeRunContext();
    ctx.config.editMiningEnabled = true;
    const res = await intake(ctx, mCoord);
    expect(mInsertEdit).not.toHaveBeenCalled();
    expect(res.gaps.some((g) => /edit mining skipped/i.test(g.message) && /no decodable body/i.test(g.message))).toBe(true);
    expect(res.sendsReconciled).toBe(1); // reconciliation unharmed
  });

  it('flag ON + body fetch fails: ISOLATED — gap noted, send reconciliation and ignition unharmed', async () => {
    mMarkSent.mockResolvedValue(1);
    mMsgBody.mockRejectedValue(new Error('gmail 500'));
    const ctx = makeRunContext();
    ctx.config.editMiningEnabled = true;
    const res = await intake(ctx, mCoord);
    expect(res.sendsReconciled).toBe(1);
    expect(mIgnite).toHaveBeenCalled(); // the campaign clock still anchored
    expect(res.gaps.some((g) => /edit mining failed/i.test(g.message))).toBe(true);
    expect(mInsertEdit).not.toHaveBeenCalled();
  });

  it('flag ON: recent edits load into IntakeResult for the Analyst (ids included)', async () => {
    const row = { id: 'de_1', draftId: 'draft_1', stagedSubject: 'S', sentSubject: 'S', stagedBody: 'a', sentBody: 'b', createdAt: '2026-07-09T00:00:00Z' };
    mRecentEdits.mockResolvedValue([row]);
    const ctx = makeRunContext();
    ctx.config.editMiningEnabled = true;
    const res = await intake(ctx, mCoord);
    expect(mRecentEdits).toHaveBeenCalledTimes(1);
    expect(res.recentDraftEdits).toEqual([row]);
  });

  it('flag ON + edits load fails: best-effort — empty array + gap, intake completes', async () => {
    mRecentEdits.mockRejectedValue(new Error('pg down'));
    const ctx = makeRunContext();
    ctx.config.editMiningEnabled = true;
    const res = await intake(ctx, mCoord);
    expect(res.recentDraftEdits).toEqual([]);
    expect(res.gaps.some((g) => /draft-edits load failed/i.test(g.message))).toBe(true);
  });
});

// GTM_OPERATOR_LINEAR_USERS: the signal report's description goes straight to the SDRs, so an intake ticket
// counts only when the Coordinator attributes its `intake` label to an operator.
describe('intake — intake tickets under the operator allowlist', () => {
  const mIntake = listIntakeTickets as unknown as ReturnType<typeof vi.fn>;
  const report = { id: 'it1', title: 'Signal report — week 2', body: 'Northwind Labs opened a Denver office' };
  const coordWith = (keep: (tickets: unknown[]) => { kept: unknown[]; dropped: Array<{ issue: { title: string }; reason: string }> }) =>
    ({ ...mCoord, keepOperatorLabelled: vi.fn(async (tickets: unknown[]) => keep(tickets)) }) as unknown as Coordinator;
  const withOperators = () => {
    const ctx = makeRunContext();
    return makeRunContext({ config: { ...ctx.config, operatorLinearUsers: ['6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b'] } });
  };

  it('drops a signal report whose label is not attributed, and says why', async () => {
    mIntake.mockResolvedValueOnce([report]);
    const coord = coordWith((t) => ({ kept: [], dropped: t.map(() => ({ issue: report, reason: 'the `intake` label was added by someone not in GTM_OPERATOR_LINEAR_USERS' })) }));
    const res = await intake(withOperators(), coord);
    expect(res.signalReport).toBeNull();
    expect(res.intakeTickets).toEqual([]);
    expect(res.gaps.some((g) => /intake ticket "Signal report — week 2" not read: the `intake` label was added by someone not in/.test(g.message))).toBe(true);
  });

  it('keeps an attributed signal report', async () => {
    mIntake.mockResolvedValueOnce([report]);
    const res = await intake(withOperators(), coordWith((t) => ({ kept: t, dropped: [] })));
    expect(res.signalReport).toBe(report.body);
  });

  it('without the allowlist the Coordinator is not asked', async () => {
    mIntake.mockResolvedValueOnce([report]);
    const coord = coordWith((t) => ({ kept: [], dropped: [] }));
    const res = await intake(makeRunContext(), coord);
    expect(res.signalReport).toBe(report.body);
    expect((coord as unknown as { keepOperatorLabelled: ReturnType<typeof vi.fn> }).keepOperatorLabelled).not.toHaveBeenCalled();
  });
});
