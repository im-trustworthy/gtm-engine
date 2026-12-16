// Follow-ups scheduler — the lean per-lead chain + the safety gates, with every integration mocked
// (no SDK/Supabase/Gmail). Pins: the Phase-A dry-run path, the Phase-B/C threaded staging path, the fail-safe
// re-check, stop/already-advanced skips, the QA hold, the cap budget + per-stage re-gate, the send-based vs
// emit-based clock, gmail_draft_id stage idempotency, --limit, and that advance is reached ONLY after a
// QA-passed draft is persisted AND (in B/C) staged.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../guardrails/index', () => ({ assertAgentAuth: vi.fn() }));
vi.mock('../pipeline/draft', () => ({ draftFollowup: vi.fn(), redraft: vi.fn() }));
vi.mock('../pipeline/qa', () => ({ qa: vi.fn() }));
vi.mock('../integrations/gmail', () => ({
  createDraft: vi.fn().mockResolvedValue({ gmailDraftId: 'gd1', gmailThreadId: 't1' }),
  getThreadHeaders: vi.fn().mockResolvedValue({ subject: 'idea', messageId: '<msg-1@mail>' }),
  // keep the real strip semantics so the "Re:" subject is exercised end-to-end
  stripReplyPrefix: (s: string) => (s ?? '').replace(/^(re|fwd?|fw)\s*:\s*/i, '').trim(),
}));
vi.mock('../integrations/supabase', () => ({
  openRunState: vi.fn().mockResolvedValue({ id: 'run_1' }),
  closeRunState: vi.fn().mockResolvedValue(undefined),
  insertRunMetrics: vi.fn().mockResolvedValue(undefined),
  getEmailStagingBudget: vi.fn().mockResolvedValue(10),
  getDueCampaigns: vi.fn().mockResolvedValue([]),
  getCampaignState: vi.fn(),
  // The scheduler hydrates the sent-thread copy for the Drafter + QA. Default [] (no prior touches).
  getPriorTouches: vi.fn().mockResolvedValue([]),
  advanceCampaignTouch: vi.fn().mockResolvedValue(1),
  upsertDraft: vi.fn().mockResolvedValue({ id: 'd1', gmailDraftId: null }),
  getContactWorkEmail: vi.fn().mockResolvedValue('jordan@northwind.example'),
  setDraftGmailDraftId: vi.fn().mockResolvedValue(undefined),
  setDraftGmailThreadId: vi.fn().mockResolvedValue(undefined),
  recordStagedEmail: vi.fn().mockResolvedValue({ id: 'se1' }),
  // Board surfacing: the contact→ticket link the scheduler resolves before posting to Linear.
  getContactTicketId: vi.fn().mockResolvedValue({ linearIssueId: 'iss_1', linearIssueUrl: null }),
  // CreditAccountant (real) pulls these from supabase; inert stubs (never reached — no reserve in followups).
  getMonthlyCreditsSpent: vi.fn().mockResolvedValue(0),
  recordCreditSpend: vi.fn().mockResolvedValue(undefined),
  // Learned context the follow-up Drafter + QA read (loaded in runFollowups, mirroring intake). Defaults are
  // the empty/null baseline (a null-context ctx); a dedicated test below sets real values and asserts they
  // reach draftFollowup/qa.
  getActiveLearnings: vi.fn().mockResolvedValue(null),
  getActivePlaybook: vi.fn().mockResolvedValue(null),
  getHookPerformance: vi.fn().mockResolvedValue([]),
  getRecentRunMemory: vi.fn().mockResolvedValue([]),
  // Each staged follow-up touch is logged to ab_log (rescan-safe via abLogTouchExists).
  appendAbLog: vi.fn().mockResolvedValue({ id: 'ab1' }),
  abLogTouchExists: vi.fn().mockResolvedValue(false),
}));

// A stub Coordinator capturing the board posts the scheduler makes after a staged+advanced follow-up.
// runFollowups constructs its own (unlike intake, which takes one as a param), so we mock the module: every
// `new Coordinator(config)` returns this single stub. vi.hoisted so the factory can close over it.
const { mCoord } = vi.hoisted(() => ({
  mCoord: {
    init: vi.fn().mockResolvedValue(undefined),
    isEnabled: true,
    postWork: vi.fn().mockResolvedValue(true),
    setPriority: vi.fn().mockResolvedValue(undefined),
    addLabel: vi.fn().mockResolvedValue(true),
    removeLabel: vi.fn().mockResolvedValue(true),
    transition: vi.fn().mockResolvedValue(undefined),
    // surfaceHold adds `follow-up-held` + posts ONE comment (latched on label presence, so
    // returns true only when NEWLY added); clearHold drops it on a successful stage / stop. Default = newly-surfaced.
    surfaceHold: vi.fn().mockResolvedValue(true),
    clearHold: vi.fn().mockResolvedValue(true),
    gaps: [] as { phase: string; message: string }[],
  },
}));
vi.mock('./coordinator', () => ({ Coordinator: vi.fn(function () { return mCoord; }) }));

import { runFollowups } from './followups';
import { draftFollowup, redraft } from '../pipeline/draft';
import { qa } from '../pipeline/qa';
import { createDraft, getThreadHeaders } from '../integrations/gmail';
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
  recordCreditSpend,
  getContactTicketId,
  getActiveLearnings,
  getActivePlaybook,
  getHookPerformance,
  getRecentRunMemory,
  appendAbLog,
  abLogTouchExists,
} from '../integrations/supabase';
import { loadConfig, type Config } from '../config';

const mDraftFollowup = draftFollowup as unknown as ReturnType<typeof vi.fn>;
const mRedraft = redraft as unknown as ReturnType<typeof vi.fn>;
const mPriorTouches = getPriorTouches as unknown as ReturnType<typeof vi.fn>;
const mQa = qa as unknown as ReturnType<typeof vi.fn>;
const mCreate = createDraft as unknown as ReturnType<typeof vi.fn>;
const mThreadHeaders = getThreadHeaders as unknown as ReturnType<typeof vi.fn>;
const mOpenRun = openRunState as unknown as ReturnType<typeof vi.fn>;
const mStaging = getEmailStagingBudget as unknown as ReturnType<typeof vi.fn>;
const mDue = getDueCampaigns as unknown as ReturnType<typeof vi.fn>;
const mState = getCampaignState as unknown as ReturnType<typeof vi.fn>;
const mAdvance = advanceCampaignTouch as unknown as ReturnType<typeof vi.fn>;
const mUpsert = upsertDraft as unknown as ReturnType<typeof vi.fn>;
const mWorkEmail = getContactWorkEmail as unknown as ReturnType<typeof vi.fn>;
const mSetDraftId = setDraftGmailDraftId as unknown as ReturnType<typeof vi.fn>;
const mSetThreadId = setDraftGmailThreadId as unknown as ReturnType<typeof vi.fn>;
const mRecordStaged = recordStagedEmail as unknown as ReturnType<typeof vi.fn>;
const mClose = closeRunState as unknown as ReturnType<typeof vi.fn>;
const mInsertMetrics = insertRunMetrics as unknown as ReturnType<typeof vi.fn>;
const mRecordCredit = recordCreditSpend as unknown as ReturnType<typeof vi.fn>;
const mTicketId = getContactTicketId as unknown as ReturnType<typeof vi.fn>;
const mLearnings = getActiveLearnings as unknown as ReturnType<typeof vi.fn>;
const mPlaybook = getActivePlaybook as unknown as ReturnType<typeof vi.fn>;
const mHookPerf = getHookPerformance as unknown as ReturnType<typeof vi.fn>;
const mRunMemory = getRecentRunMemory as unknown as ReturnType<typeof vi.fn>;
const mAppendAbLog = appendAbLog as unknown as ReturnType<typeof vi.fn>;
const mAbLogExists = abLogTouchExists as unknown as ReturnType<typeof vi.fn>;
const mPostWork = mCoord.postWork as unknown as ReturnType<typeof vi.fn>;
const mSetPriority = mCoord.setPriority as unknown as ReturnType<typeof vi.fn>;
const mAddLabel = mCoord.addLabel as unknown as ReturnType<typeof vi.fn>;
const mSurfaceHold = mCoord.surfaceHold as unknown as ReturnType<typeof vi.fn>;
const mClearHold = mCoord.clearHold as unknown as ReturnType<typeof vi.fn>;
const mInit = mCoord.init as unknown as ReturnType<typeof vi.fn>;

const cfg = (phase: 'A' | 'B' | 'C'): Config => ({ ...loadConfig(), rolloutPhase: phase });

const due = (o: Partial<{ contactId: string; touchNumber: number; maxTouches: number; hooksUsed: string[]; gmailThreadId: string | null; cadenceDays: number | null }> = {}) => ({
  contactId: o.contactId ?? 'c1',
  channel: 'email',
  touchNumber: o.touchNumber ?? 1,
  maxTouches: o.maxTouches ?? 3,
  hooksUsed: o.hooksUsed ?? ['new-leader'],
  gmailThreadId: o.gmailThreadId === undefined ? 't1' : o.gmailThreadId,
  nextTouchDueAt: '2026-06-20T09:00:00Z',
  lifecycleStage: 'sent',
  cadenceDays: o.cadenceDays === undefined ? null : o.cadenceDays,
  contact: { apolloContactId: 'apc1', fullName: 'Jordan M.', title: 'VP', assignedChannel: 'email', assignedHookId: 'new-leader', company: 'Northwind Labs', triggerSignal: 'new VP of Marketing', icpFitRationale: 'fit' },
});
// draftFollowup stamps a deterministic variantId (followup-t<N>) — reflect that here so the persist assertion is realistic.
const pkgWith = (hookId = 'dirty-crm') => [{ apolloContactId: 'apc1', drafts: [{ apolloContactId: 'apc1', channel: 'email', hookId, variantId: 'followup-t2', isFollowup: true, touchNumber: 2, subject: 'fresh subject', body: 'follow-up', proofClaimsUsed: [], prospectSources: [] }] }];

beforeEach(() => {
  mOpenRun.mockReset().mockResolvedValue({ id: 'run_1' });
  mStaging.mockReset().mockResolvedValue(10);
  mDue.mockReset().mockResolvedValue([]);
  mState.mockReset().mockResolvedValue({ status: 'active', touchNumber: 1, maxTouches: 3, hooksUsed: ['new-leader'], nextTouchDueAt: '2026-06-20T09:00:00Z' });
  mAdvance.mockReset().mockResolvedValue(1);
  mUpsert.mockReset().mockResolvedValue({ id: 'd1', gmailDraftId: null });
  mDraftFollowup.mockReset().mockResolvedValue(pkgWith());
  mRedraft.mockReset().mockResolvedValue([]);
  mPriorTouches.mockReset().mockResolvedValue([]);
  mQa.mockReset().mockImplementation(async (_ctx, packages: any) => ({ passed: packages.flatMap((p: any) => p.drafts), flagged: [], revisionRequests: [], summary: 'ok' }));
  mCreate.mockReset().mockResolvedValue({ gmailDraftId: 'gd1', gmailThreadId: 't1' });
  mThreadHeaders.mockReset().mockResolvedValue({ subject: 'idea', messageId: '<msg-1@mail>' });
  mWorkEmail.mockReset().mockResolvedValue('jordan@northwind.example');
  mSetDraftId.mockReset().mockResolvedValue(undefined);
  mSetThreadId.mockReset().mockResolvedValue(undefined);
  mRecordStaged.mockReset().mockResolvedValue({ id: 'se1' });
  mClose.mockReset().mockResolvedValue(undefined);
  mInsertMetrics.mockReset().mockResolvedValue(undefined);
  mRecordCredit.mockReset().mockResolvedValue(undefined);
  mTicketId.mockReset().mockResolvedValue({ linearIssueId: 'iss_1', linearIssueUrl: null });
  mLearnings.mockReset().mockResolvedValue(null);
  mPlaybook.mockReset().mockResolvedValue(null);
  mHookPerf.mockReset().mockResolvedValue([]);
  mRunMemory.mockReset().mockResolvedValue([]);
  mAppendAbLog.mockReset().mockResolvedValue({ id: 'ab1' });
  mAbLogExists.mockReset().mockResolvedValue(false);
  mPostWork.mockReset().mockResolvedValue(true);
  mSetPriority.mockReset().mockResolvedValue(undefined);
  mAddLabel.mockReset().mockResolvedValue(true);
  mSurfaceHold.mockReset().mockResolvedValue(true);
  mClearHold.mockReset().mockResolvedValue(true);
  mInit.mockReset().mockResolvedValue(undefined);
  mCoord.gaps.length = 0;
});

describe('runFollowups — Phase A dry-run (stages nothing, emit-based clock)', () => {
  it('generates → QA → persists (not_sent) → advances on an EMIT clock; nothing staged', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);
    const res = await runFollowups(cfg('A'));
    expect(res.advanced).toBe(1);
    expect(res.staged).toBe(0);
    expect(mCreate).not.toHaveBeenCalled();
    expect(mThreadHeaders).not.toHaveBeenCalled();
    expect(mDraftFollowup).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.anything(), expect.objectContaining({ touchNumber: 2, excludeHooks: ['new-leader'] }));
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ contact_id: 'c1', is_followup: true, touch_number: 2, variant_id: 'followup-t2', review_status: 'approved', send_status: 'not_sent' }));
    // emit-based clock: a non-null due date (now + cadence)
    expect(mAdvance).toHaveBeenCalledWith(expect.objectContaining({ contactId: 'c1', fromTouchNumber: 1, maxTouches: 3, hooksUsed: ['new-leader', 'dirty-crm'], nextTouchDueAt: expect.any(String) }));
  });

  it('persists a run_metrics row (trigger_source campaign) so the dashboard counts follow-up tokens', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);
    await runFollowups(cfg('A'));
    expect(mInsertMetrics).toHaveBeenCalledTimes(1);
    expect(mInsertMetrics).toHaveBeenCalledWith(expect.objectContaining({ runId: 'run_1', triggerSource: 'campaign', tokens: expect.any(Object) }));
  });

  it('passes the dual-cap staging budget (min of ≤7d, ≤per-day) to the due-query', async () => {
    const c = cfg('A');
    mStaging.mockResolvedValue(2); // budget 2
    mDue.mockResolvedValue([]);
    await runFollowups(c);
    expect(mDue).toHaveBeenCalledWith(expect.any(String), 2);
  });

  it('fails CLOSED on a cap-read error: budget 0, NO due-query, nothing generated', async () => {
    mStaging.mockRejectedValue(new Error('cap down'));
    const res = await runFollowups(cfg('A'));
    expect(mDue).not.toHaveBeenCalled();
    expect(mDraftFollowup).not.toHaveBeenCalled();
    expect(res.due).toBe(0);
    expect(res.gaps.some((g) => /cap read failed|fail-closed/i.test(g))).toBe(true);
  });

  it('cap reached (budget 0) → no due-query, nothing generated', async () => {
    const c = cfg('A');
    mStaging.mockResolvedValue(0);
    const res = await runFollowups(c);
    expect(mDue).not.toHaveBeenCalled();
    expect(res.gaps.some((g) => /no follow-up budget/i.test(g))).toBe(true);
  });
});

describe('runFollowups — Phase B/C staging (threaded Gmail drafts, send-based clock)', () => {
  it('Phase B is NOT inert — it stages a THREADED follow-up draft and advances with a CLEARED clock', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1, gmailThreadId: 't1' })]);
    const res = await runFollowups(cfg('B'));
    expect(mOpenRun).toHaveBeenCalled();
    expect(res.advanced).toBe(1);
    expect(res.staged).toBe(1);
    // threaded under the campaign conversation: threadId + In-Reply-To/References + "Re: <original>" subject
    expect(mCreate).toHaveBeenCalledWith(expect.objectContaining({ to: 'jordan@northwind.example', subject: 'Re: idea', threadId: 't1', inReplyTo: '<msg-1@mail>', references: '<msg-1@mail>' }));
    expect(mSetDraftId).toHaveBeenCalledWith('d1', 'gd1');
    expect(mRecordStaged).toHaveBeenCalledWith(expect.objectContaining({ contact_id: 'c1', gmail_draft_id: 'gd1', status: 'staged' }));
    // persisted as approved_to_send with the threaded subject
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ send_status: 'approved_to_send', subject: 'Re: idea', touch_number: 2 }));
    // send-based clock: the next cadence anchors on the operator's real send → clear next_touch_due_at now
    expect(mAdvance).toHaveBeenCalledWith(expect.objectContaining({ contactId: 'c1', fromTouchNumber: 1, nextTouchDueAt: null }));
  });

  it('reads the dual-cap staging budget with the configured ≤7d + ≤per-day caps (per-day cap wiring)', async () => {
    const c = cfg('B');
    mDue.mockResolvedValue([due()]);
    await runFollowups(c);
    expect(mStaging).toHaveBeenCalledWith(c.emailCapPerRolling7Days, c.emailDraftsPerDayMax, c.emailStagingCapEnabled);
  });

  it('Phase C stages the same way (drafts staged in C too)', async () => {
    mDue.mockResolvedValue([due()]);
    const res = await runFollowups(cfg('C'));
    expect(res.staged).toBe(1);
    expect(mCreate).toHaveBeenCalled();
  });

  it('IDEMPOTENT: a draft already carrying a gmail_draft_id is NOT re-created, but still advances', async () => {
    mDue.mockResolvedValue([due()]);
    mUpsert.mockResolvedValue({ id: 'd1', gmailDraftId: 'gd_existing' }); // staged on a prior run, advance failed
    const res = await runFollowups(cfg('B'));
    expect(mCreate).not.toHaveBeenCalled();
    expect(mRecordStaged).not.toHaveBeenCalled();
    expect(res.staged).toBe(1);
    expect(res.advanced).toBe(1);
  });

  it('HOLDS (no stage, no advance) when the contact has no work_email', async () => {
    mDue.mockResolvedValue([due()]);
    mWorkEmail.mockResolvedValue(null);
    const res = await runFollowups(cfg('B'));
    expect(res.held).toBe(1);
    expect(mDraftFollowup).not.toHaveBeenCalled(); // bail before generation
    expect(mCreate).not.toHaveBeenCalled();
    expect(mAdvance).not.toHaveBeenCalled();
  });

  it('HOLDS when the campaign has no gmail_thread_id to follow up in', async () => {
    mDue.mockResolvedValue([due({ gmailThreadId: null })]);
    const res = await runFollowups(cfg('B'));
    expect(res.held).toBe(1);
    expect(mThreadHeaders).not.toHaveBeenCalled();
    expect(mAdvance).not.toHaveBeenCalled();
  });

  it('HOLDS when the thread has no parent Message-ID (can\'t thread reliably)', async () => {
    mDue.mockResolvedValue([due()]);
    mThreadHeaders.mockResolvedValue(null);
    const res = await runFollowups(cfg('B'));
    expect(res.held).toBe(1);
    expect(mCreate).not.toHaveBeenCalled();
    expect(mAdvance).not.toHaveBeenCalled();
  });

  it('HOLDS when createDraft fails — does NOT advance (touch retries next run)', async () => {
    mDue.mockResolvedValue([due()]);
    mCreate.mockRejectedValue(new Error('gmail 500'));
    const res = await runFollowups(cfg('B'));
    expect(res.held).toBe(1);
    expect(mAdvance).not.toHaveBeenCalled();
  });

  it('per-stage cap RE-GATE: budget at run start but cap hit at stage time → HELD, no advance', async () => {
    const c = cfg('B');
    mDue.mockResolvedValue([due()]);
    mStaging.mockReset().mockResolvedValueOnce(10).mockResolvedValue(0); // run-start budget, then cap reached at stage time
    const res = await runFollowups(c);
    expect(mCreate).not.toHaveBeenCalled();
    expect(res.held).toBe(1);
    expect(mAdvance).not.toHaveBeenCalled();
  });

  it('in-run reservation: budget 1 but 2 due → exactly ONE mints+advances, the other HELD (cap never blown)', async () => {
    const c = cfg('B');
    mStaging.mockResolvedValue(1); // budget 1 → exactly one slot
    mDue.mockResolvedValue([due({ contactId: 'c1' }), due({ contactId: 'c2' })]); // two due, only one slot
    const res = await runFollowups(c);
    expect(mCreate).toHaveBeenCalledTimes(1); // only one Gmail draft minted this run
    expect(res.staged).toBe(1);
    expect(res.advanced).toBe(1);
    expect(res.held).toBe(1);
    expect(mDue).toHaveBeenCalledWith(expect.any(String), 1); // due-query also clamped to budget
  });

  it('HOLDS when the gmail_draft_id persist fails after mint — does NOT advance (idempotency key unrecorded)', async () => {
    mDue.mockResolvedValue([due()]);
    mSetDraftId.mockRejectedValue(new Error('drafts update 500'));
    const res = await runFollowups(cfg('B'));
    expect(mCreate).toHaveBeenCalledTimes(1); // the draft WAS minted (orphan risk — mirrors the net-new path)
    expect(res.held).toBe(1);
    expect(mAdvance).not.toHaveBeenCalled();
  });
});

describe('runFollowups — --limit (one-at-a-time Phase-B pilot rollout)', () => {
  it('caps the due-query to min(budget, limit)', async () => {
    mDue.mockResolvedValue([]);
    await runFollowups(cfg('B'), { limit: 1 });
    expect(mDue).toHaveBeenCalledWith(expect.any(String), 1);
  });

  it('--limit 0 stages nothing this run', async () => {
    const res = await runFollowups(cfg('B'), { limit: 0 });
    expect(mDue).not.toHaveBeenCalled();
    expect(res.gaps.some((g) => /limit 0|0 follow-ups/i.test(g))).toBe(true);
  });
});

describe('runFollowups — --dry-run rehearses the Phase-B path and writes NOTHING', () => {
  it('SAFETY: exercises the reads + generation but performs ZERO writes (no Gmail draft, no DB write)', async () => {
    mDue.mockResolvedValue([due()]);
    const res = await runFollowups(cfg('B'), { dryRun: true });
    // every write/send path is unreachable in dry-run
    expect(mOpenRun).not.toHaveBeenCalled();
    expect(mClose).not.toHaveBeenCalled();
    expect(mInsertMetrics).not.toHaveBeenCalled(); // observability row is inside the !dryRun guard
    expect(mUpsert).not.toHaveBeenCalled();
    expect(mCreate).not.toHaveBeenCalled();
    expect(mSetDraftId).not.toHaveBeenCalled();
    expect(mSetThreadId).not.toHaveBeenCalled();
    expect(mRecordStaged).not.toHaveBeenCalled();
    expect(mAdvance).not.toHaveBeenCalled();
    // The board is never touched in dry-run — no Coordinator.init, no ticket lookup, no posts/bumps.
    expect(mInit).not.toHaveBeenCalled();
    expect(mTicketId).not.toHaveBeenCalled();
    expect(mPostWork).not.toHaveBeenCalled();
    expect(mSetPriority).not.toHaveBeenCalled();
    expect(mAddLabel).not.toHaveBeenCalled();
    // but the real read + generate + QA path DID run (a faithful rehearsal)
    expect(mDue).toHaveBeenCalled();
    expect(mState).toHaveBeenCalled();
    expect(mWorkEmail).toHaveBeenCalled();
    expect(mThreadHeaders).toHaveBeenCalledWith('t1');
    expect(mDraftFollowup).toHaveBeenCalled();
    expect(mQa).toHaveBeenCalled();
  });

  it('produces an accurate staging PLAN (recipient, threaded Re: subject, thread headers, null clock)', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1, maxTouches: 3 })]);
    const res = await runFollowups(cfg('B'), { dryRun: true });
    expect(res.dryRun).toBe(true);
    expect(res.planned).toBe(1);
    expect(res.staged).toBe(0);
    expect(res.plans).toHaveLength(1);
    expect(res.plans[0]).toMatchObject({
      contactId: 'c1',
      touchNumber: 2,
      recipient: 'jordan@northwind.example',
      subject: 'Re: idea',
      threadId: 't1',
      inReplyTo: '<msg-1@mail>',
      nextDue: null, // Phase B clears the clock — re-anchors on the real send
      exhausts: false,
    });
    expect(res.markdown).toMatch(/DRY RUN/);
    expect(res.markdown).toMatch(/Nothing was written or sent/);
  });

  it('flags a touch that WOULD exhaust the sequence (touch reaches max)', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 2, maxTouches: 3 })]); // next touch = 3 == max
    mState.mockResolvedValue({ status: 'active', touchNumber: 2, maxTouches: 3, hooksUsed: ['new-leader'], nextTouchDueAt: '2026-06-20T09:00:00Z' });
    const res = await runFollowups(cfg('B'), { dryRun: true });
    expect(res.plans[0]).toMatchObject({ touchNumber: 3, exhausts: true });
  });

  it('still respects the safety gates: a stopped sequence is SKIPPED with no plan (and still no writes)', async () => {
    mDue.mockResolvedValue([due()]);
    mState.mockResolvedValue({ status: 'stopped_reply', touchNumber: 1, maxTouches: 3, hooksUsed: [], nextTouchDueAt: null });
    const res = await runFollowups(cfg('B'), { dryRun: true });
    expect(res.skipped).toBe(1);
    expect(res.planned).toBe(0);
    expect(res.plans).toHaveLength(0);
    expect(mDraftFollowup).not.toHaveBeenCalled();
    expect(mCreate).not.toHaveBeenCalled();
  });

  it('CREDIT-LEDGER ESCAPE CLOSED: dry-run zeroes the Apollo run budget so generation cannot write the ledger', async () => {
    mDue.mockResolvedValue([due()]);
    // Simulate the live Drafter trying a paid Apollo call during generation: reserve→(if allowed)→confirm.
    // The REAL CreditAccountant runs here (only the supabase writes are mocked), so a non-zero budget WOULD
    // reach recordCreditSpend. dry-run constructs it with budget 0 → reserve refused → no ledger write.
    const trySpend = async (ctx: any) => {
      const chk = await ctx.creditAccountant.reserve(1);
      if (chk.allowed) await ctx.creditAccountant.confirm(1, 'apollo_news_search');
      return pkgWith();
    };
    // An explicit non-zero run budget: loadConfig() zeroes it when the environment's phase is A (the default)
    // and cfg() only overrides rolloutPhase, so without this both runs could start from 0 and prove nothing.
    const funded = { ...cfg('B'), apolloRunCreditBudget: 200 };
    mDraftFollowup.mockImplementation(trySpend);
    await runFollowups(funded, { dryRun: true });
    expect(mRecordCredit).not.toHaveBeenCalled();

    // Control: the SAME spend attempt in a non-dry run (full budget) DOES reach the ledger — proves the
    // assertion above isn't vacuous; the dry-run zeroing is what blocks it.
    mDraftFollowup.mockImplementation(trySpend);
    await runFollowups(funded);
    expect(mRecordCredit).toHaveBeenCalled();
  });

  it('Phase A dry-run: plan shows the model subject, NO thread, and the EMIT clock (now+cadence)', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1, maxTouches: 3 })]);
    const res = await runFollowups(cfg('A'), { dryRun: true });
    expect(mThreadHeaders).not.toHaveBeenCalled(); // Phase A resolves no thread
    expect(res.plans[0]).toMatchObject({
      contactId: 'c1',
      touchNumber: 2,
      recipient: '(Phase A — no recipient resolved)',
      subject: 'fresh subject', // the model's subject, NOT "Re: …"
      threadId: null,
      inReplyTo: null,
      exhausts: false,
    });
    expect(typeof res.plans[0]!.nextDue).toBe('string'); // emit clock: a concrete future date
  });

  it('Phase A dry-run + final touch: the EMIT clock still emits now+cadence (the final touch does not clear it)', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 2, maxTouches: 3 })]); // next touch = 3 == max → the FINAL touch
    mState.mockResolvedValue({ status: 'active', touchNumber: 2, maxTouches: 3, hooksUsed: ['new-leader'], nextTouchDueAt: '2026-06-20T09:00:00Z' });
    const res = await runFollowups(cfg('A'), { dryRun: true });
    // The final touch stays active with the emit clock (now+cadence); getDueCampaigns then excludes it
    // (touch >= max) so it's never re-generated. `exhausts` is just the "this is the final touch" display flag.
    expect(res.plans[0]).toMatchObject({ touchNumber: 3, exhausts: true });
    expect(typeof res.plans[0]!.nextDue).toBe('string'); // emit clock, NOT null (mirrors the real advance)
  });

  it('aggregates a multi-due dry-run: planned count + plans array span all leads', async () => {
    mDue.mockResolvedValue([due({ contactId: 'c1' }), due({ contactId: 'c2' })]);
    const res = await runFollowups(cfg('B'), { dryRun: true });
    expect(res.planned).toBe(2);
    expect(res.plans.map((p) => p.contactId).sort()).toEqual(['c1', 'c2']);
    expect(mCreate).not.toHaveBeenCalled();
  });

  it('a HELD lead in dry-run (no work_email) counts held, emits NO plan, and still writes nothing', async () => {
    mDue.mockResolvedValue([due()]);
    mWorkEmail.mockResolvedValue(null);
    const res = await runFollowups(cfg('B'), { dryRun: true });
    expect(res.held).toBe(1);
    expect(res.planned).toBe(0);
    expect(res.plans).toHaveLength(0);
    expect(mDraftFollowup).not.toHaveBeenCalled();
    expect(mUpsert).not.toHaveBeenCalled();
  });
});

describe('runFollowups — the no-send-after-reply safety gates (no follow-up to a replied/uncertain contact)', () => {
  it('FAIL-SAFE: a re-check read error HOLDS the touch (never generates)', async () => {
    mDue.mockResolvedValue([due()]);
    mState.mockRejectedValue(new Error('db down'));
    const res = await runFollowups(cfg('B'));
    expect(res.held).toBe(1);
    expect(mDraftFollowup).not.toHaveBeenCalled(); // never generate when state is uncertain
    expect(mCreate).not.toHaveBeenCalled();
    expect(mAdvance).not.toHaveBeenCalled();
  });

  it('a sequence stopped since the due-query (status != active) → skipped, never generated or staged', async () => {
    mDue.mockResolvedValue([due()]);
    mState.mockResolvedValue({ status: 'stopped_reply', touchNumber: 1, maxTouches: 3, hooksUsed: [], nextTouchDueAt: null });
    const res = await runFollowups(cfg('B'));
    expect(res.skipped).toBe(1);
    expect(mDraftFollowup).not.toHaveBeenCalled();
    expect(mCreate).not.toHaveBeenCalled();
  });

  it('an already-advanced sequence (touch moved on) → skipped (no duplicate touch)', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);
    mState.mockResolvedValue({ status: 'active', touchNumber: 2, maxTouches: 3, hooksUsed: [], nextTouchDueAt: null });
    const res = await runFollowups(cfg('A'));
    expect(res.skipped).toBe(1);
    expect(mDraftFollowup).not.toHaveBeenCalled();
  });
});

describe('runFollowups — QA + persist gate the advance', () => {
  it('a QA-flagged follow-up HOLDS and does NOT advance or stage (no un-QA\'d touch)', async () => {
    mDue.mockResolvedValue([due()]);
    mQa.mockResolvedValue({ passed: [], flagged: [{ draft: pkgWith()[0]!.drafts[0], reason: 'tone' }], revisionRequests: [], summary: 'flagged' });
    const res = await runFollowups(cfg('B'));
    expect(res.held).toBe(1);
    expect(mCreate).not.toHaveBeenCalled();
    expect(mAdvance).not.toHaveBeenCalled();
  });

  it('a persist failure HOLDS and does NOT advance (never move the clock past an unrecorded touch)', async () => {
    mDue.mockResolvedValue([due()]);
    mUpsert.mockRejectedValue(new Error('insert failed'));
    const res = await runFollowups(cfg('A'));
    expect(res.held).toBe(1);
    expect(mAdvance).not.toHaveBeenCalled();
  });

  it('an advance no-op (CAS miss, already advanced concurrently) → skipped, not counted as advanced', async () => {
    mDue.mockResolvedValue([due()]);
    mAdvance.mockResolvedValue(0);
    const res = await runFollowups(cfg('A'));
    expect(res.advanced).toBe(0);
    expect(res.skipped).toBe(1);
  });
});

describe('runFollowups — board surfacing: the staged follow-up lands on the Linear card', () => {
  it('a due follow-up posts the draft + recommendation, bumps Urgent + follow-up-due', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1, maxTouches: 3 })]); // next touch = 2/3 — a due (non-final) touch
    const res = await runFollowups(cfg('B'));
    expect(res.advanced).toBe(1);
    expect(res.staged).toBe(1);
    expect(mInit).toHaveBeenCalled(); // Phase B non-dry inits the coordinator (ensure states/labels)
    expect(mTicketId).toHaveBeenCalledWith('c1');
    // the draft copy ON the ticket (Drafter heading names the touch + fresh hook; body carries the Re: subject)
    expect(mPostWork).toHaveBeenCalledWith('iss_1', 'Drafter — Touch 2/3 (fresh hook dirty-crm)', expect.stringContaining('follow-up'));
    expect(mPostWork).toHaveBeenCalledWith('iss_1', expect.stringContaining('Drafter — Touch 2/3'), expect.stringContaining('Re: idea'));
    // the reminder (PM) — recommended next touch; the body carries the cadence re-anchor + the next-touch ETA
    expect(mPostWork).toHaveBeenCalledWith('iss_1', expect.stringContaining('PM — Recommended next touch: Touch 2'), expect.stringContaining('Touch 3 will be due'));
    // float to the TOP: Urgent (1) + follow-up-due
    expect(mSetPriority).toHaveBeenCalledWith('iss_1', 1);
    expect(mAddLabel).toHaveBeenCalledWith('iss_1', 'follow-up-due');
    expect(mAddLabel).not.toHaveBeenCalledWith('iss_1', 'sequence-done');
  });

  it('posts the Drafter draft FIRST and the PM reminder LAST (so the reminder shows on TOP — newest-first)', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1, maxTouches: 3 })]);
    await runFollowups(cfg('B'));
    expect(mPostWork).toHaveBeenCalledTimes(2);
    expect(mPostWork.mock.calls[0]![1]).toMatch(/^Drafter —/); // posted first → sits below
    expect(mPostWork.mock.calls[1]![1]).toMatch(/^PM —/); // posted last → floats to the top of the comment list
  });

  it('the FINAL touch owes a send like any other — Urgent + follow-up-due, posts "FINAL touch" (NOT sequence-done/None)', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 2, maxTouches: 3 })]); // next touch = 3 == max → the FINAL touch
    mState.mockResolvedValue({ status: 'active', touchNumber: 2, maxTouches: 3, hooksUsed: ['new-leader'], nextTouchDueAt: '2026-06-20T09:00:00Z' });
    const res = await runFollowups(cfg('B'));
    expect(res.advanced).toBe(1);
    // The final touch is staged-but-unsent → it owes a send, so it floats to the top (Urgent + follow-up-due)
    // and its PM reminder flags it's the LAST touch + that re-engagement options follow once sent + cadence elapses.
    // sequence-done is not applied on stage (it belongs only to the terminal Close disposition).
    expect(mPostWork).toHaveBeenCalledWith('iss_1', expect.stringContaining('PM — Touch 3/3 · FINAL touch · due now'), expect.stringContaining('re-engagement options'));
    expect(mSetPriority).toHaveBeenCalledWith('iss_1', 1); // Urgent — floats to the TOP (the send is owed)
    expect(mAddLabel).toHaveBeenCalledWith('iss_1', 'follow-up-due');
    expect(mAddLabel).not.toHaveBeenCalledWith('iss_1', 'sequence-done');
    expect(mSetPriority).not.toHaveBeenCalledWith('iss_1', 0);
  });

  it('Phase A surfaces NOTHING to the board (nothing staged; the card isn\'t In Sequence)', async () => {
    mDue.mockResolvedValue([due()]);
    const res = await runFollowups(cfg('A'));
    expect(res.advanced).toBe(1); // the clock still advances on the emit-based Phase-A path
    expect(mInit).not.toHaveBeenCalled();
    expect(mTicketId).not.toHaveBeenCalled();
    expect(mPostWork).not.toHaveBeenCalled();
    expect(mSetPriority).not.toHaveBeenCalled();
    expect(mAddLabel).not.toHaveBeenCalled();
  });

  it('ISOLATED: a Linear failure is a gap only — the touch still staged + advanced (never blocks/re-sends)', async () => {
    mDue.mockResolvedValue([due()]);
    mTicketId.mockRejectedValue(new Error('linear 500'));
    const res = await runFollowups(cfg('B'));
    expect(res.staged).toBe(1); // the email is in the mailbox
    expect(res.advanced).toBe(1); // and the clock advanced — the board write is downstream + best-effort
    expect(res.gaps.some((g) => /board surfacing failed/i.test(g))).toBe(true);
  });

  it('a contact with no Linear ticket → no posts, no error, advance still happens', async () => {
    mDue.mockResolvedValue([due()]);
    mTicketId.mockResolvedValue(null); // never ticketed (e.g. Linear was off when sourced)
    const res = await runFollowups(cfg('B'));
    expect(res.advanced).toBe(1);
    expect(mPostWork).not.toHaveBeenCalled();
    expect(mSetPriority).not.toHaveBeenCalled();
    expect(res.gaps.some((g) => /board surfacing failed/i.test(g))).toBe(false); // a clean no-op, not an error
  });

  it('a follow-up HELD before the advance (QA flag) posts no SUCCESS board work (no draft/reminder, no follow-up-due/Urgent)', async () => {
    mDue.mockResolvedValue([due()]);
    mQa.mockResolvedValue({ passed: [], flagged: [{ draft: pkgWith()[0]!.drafts[0], reason: 'tone' }], revisionRequests: [], summary: 'flagged' });
    const res = await runFollowups(cfg('B'));
    expect(res.held).toBe(1);
    // The staged-follow-up board surface (Drafter draft + PM reminder + follow-up-due + Urgent) never runs — the
    // touch never advanced. (The hold-VISIBILITY surface is separate: see the hold-visibility block below.)
    expect(mPostWork).not.toHaveBeenCalled();
    expect(mAddLabel).not.toHaveBeenCalledWith('iss_1', 'follow-up-due');
    expect(mSetPriority).not.toHaveBeenCalled();
  });

  it('IDEMPOTENT: a Phase-B CAS no-op (already advanced this window) posts NOTHING — no double-surfacing on rescan', async () => {
    // The board step sits AFTER advanceCampaignTouch and only runs when it advanced. A re-seen/already-advanced
    // sequence (the nightly 7d rescan or a concurrent cron) returns a 0-row CAS → skipped → never re-posts the
    // draft, re-bumps Urgent, or re-applies follow-up-due. This pins that ordering invariant in the staging phase.
    mDue.mockResolvedValue([due()]);
    mAdvance.mockResolvedValue(0); // CAS no-op: the touch was already advanced
    const res = await runFollowups(cfg('B'));
    expect(res.skipped).toBe(1);
    expect(res.advanced).toBe(0);
    expect(mTicketId).not.toHaveBeenCalled();
    expect(mPostWork).not.toHaveBeenCalled();
    expect(mSetPriority).not.toHaveBeenCalled();
    expect(mAddLabel).not.toHaveBeenCalled();
  });
});

describe('runFollowups — hold visibility: a HELD due follow-up is surfaced on its Linear card, not just gaps[]', () => {
  it('(a) a held follow-up (QA flag) surfaces the hold on the card with the SAME reason it pushes to gaps', async () => {
    mDue.mockResolvedValue([due()]);
    mQa.mockResolvedValue({ passed: [], flagged: [{ draft: pkgWith()[0]!.drafts[0], reason: 'tone' }], revisionRequests: [], summary: 'flagged' });
    const res = await runFollowups(cfg('B'));
    expect(res.held).toBe(1);
    expect(mTicketId).toHaveBeenCalledWith('c1'); // the contact→ticket link is resolved for the surface
    // surfaceHold is handed the SAME reason string that lands in the run-summary gaps[] line (single source of truth)
    const reason = res.gaps.find((g) => /flagged by QA/i.test(g))!;
    expect(reason).toBeDefined();
    expect(mSurfaceHold).toHaveBeenCalledWith('iss_1', reason);
    // hold semantics unchanged: nothing staged, nothing advanced, the success board post never runs
    expect(res.advanced).toBe(0);
    expect(res.staged).toBe(0);
    expect(mAdvance).not.toHaveBeenCalled();
    expect(mAddLabel).not.toHaveBeenCalledWith('iss_1', 'follow-up-due');
  });

  it('(b) idempotency is the label latch: the followups layer always calls surfaceHold; the coordinator no-ops the re-post when already latched (returns false)', async () => {
    // A touch that holds every night calls surfaceHold every run — the DEDUP lives in surfaceHold (the label
    // presence latch, unit-tested in coordinator.test.ts). Here we pin that a second run whose card already
    // carries the label (surfaceHold → false) still holds cleanly and adds NO duplicate board work.
    mDue.mockResolvedValue([due()]);
    mQa.mockResolvedValue({ passed: [], flagged: [{ draft: pkgWith()[0]!.drafts[0], reason: 'tone' }], revisionRequests: [], summary: 'flagged' });
    mSurfaceHold.mockResolvedValue(false); // label already present on a prior run → no new comment
    const res = await runFollowups(cfg('B'));
    expect(res.held).toBe(1);
    expect(mSurfaceHold).toHaveBeenCalledTimes(1);
    expect(mPostWork).not.toHaveBeenCalled(); // no success board post either way
    expect(res.gaps.some((g) => /hold surfacing failed/i.test(g))).toBe(false); // false ≠ error
  });

  it('(c) a later SUCCESSFUL stage clears follow-up-held (mirrors the awaiting-send/follow-up-due clears)', async () => {
    mDue.mockResolvedValue([due()]); // QA passes (default mock) → stages + advances → postFollowupToBoard runs
    const res = await runFollowups(cfg('B'));
    expect(res.advanced).toBe(1);
    expect(res.staged).toBe(1);
    expect(mClearHold).toHaveBeenCalledWith('iss_1'); // the success path drops the stale hold flag
  });

  it('(d) a Linear failure while surfacing the hold does NOT throw — the touch is still HELD (no stage/advance)', async () => {
    mDue.mockResolvedValue([due()]);
    mQa.mockResolvedValue({ passed: [], flagged: [{ draft: pkgWith()[0]!.drafts[0], reason: 'tone' }], revisionRequests: [], summary: 'flagged' });
    mTicketId.mockRejectedValue(new Error('linear 500')); // surfaceHoldToBoard's ticket lookup throws
    const res = await runFollowups(cfg('B')); // must not reject
    expect(res.held).toBe(1); // still held
    expect(res.advanced).toBe(0);
    expect(mAdvance).not.toHaveBeenCalled();
    expect(res.gaps.some((g) => /hold surfacing failed/i.test(g))).toBe(true); // recorded as a gap, best-effort
  });

  it('a hold in --dry-run surfaces NOTHING (writes nothing — symmetric with the rest of the dry-run guarantee)', async () => {
    mDue.mockResolvedValue([due()]);
    mQa.mockResolvedValue({ passed: [], flagged: [{ draft: pkgWith()[0]!.drafts[0], reason: 'tone' }], revisionRequests: [], summary: 'flagged' });
    const res = await runFollowups(cfg('B'), { dryRun: true });
    expect(res.held).toBe(1);
    expect(mTicketId).not.toHaveBeenCalled();
    expect(mSurfaceHold).not.toHaveBeenCalled();
  });

  it('Phase A holds surface NOTHING to the board (the card isn\'t In Sequence — nothing to flag)', async () => {
    mDue.mockResolvedValue([due()]);
    mQa.mockResolvedValue({ passed: [], flagged: [{ draft: pkgWith()[0]!.drafts[0], reason: 'tone' }], revisionRequests: [], summary: 'flagged' });
    const res = await runFollowups(cfg('A'));
    expect(res.held).toBe(1);
    expect(mSurfaceHold).not.toHaveBeenCalled();
  });
});

describe('runFollowups — per-lead cadence drives the scheduler (not the global config)', () => {
  it('the campaign’s per-lead cadence shows in the board reminder (~Nd), overriding the config default', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1, maxTouches: 3, cadenceDays: 9 })]);
    await runFollowups(cfg('B'));
    expect(mPostWork).toHaveBeenCalledWith('iss_1', expect.stringContaining('PM — Recommended next touch'), expect.stringContaining('~9d'));
  });

  it('a null per-lead cadence falls back to the config default (6d) in the reminder', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1, cadenceDays: null })]);
    await runFollowups(cfg('B'));
    expect(mPostWork).toHaveBeenCalledWith('iss_1', expect.stringContaining('PM — Recommended next touch'), expect.stringContaining('~6d'));
  });

  it('Phase-A emit clock advances on the per-lead cadence (a non-null due-date, not the config one)', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1, maxTouches: 3, cadenceDays: 12 })]);
    const res = await runFollowups(cfg('A'));
    expect(res.advanced).toBe(1);
    // emit-based: nowIso + 12d. Assert it's ~12 days out (not the config 6), tolerant of runtime now.
    const { nextTouchDueAt } = mAdvance.mock.calls[0]![0] as { nextTouchDueAt: string };
    const days = (Date.parse(nextTouchDueAt) - Date.now()) / 86400_000;
    expect(days).toBeGreaterThan(11.5);
    expect(days).toBeLessThan(12.5);
  });

  it('a per-lead maxTouches=2 makes Touch-2 the FINAL touch (final where the default 3 would not be)', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1, maxTouches: 2, cadenceDays: 6 })]); // next touch = 2 == max → the FINAL touch
    mState.mockResolvedValue({ status: 'active', touchNumber: 1, maxTouches: 2, hooksUsed: ['new-leader'], nextTouchDueAt: '2026-06-20T09:00:00Z' });
    const res = await runFollowups(cfg('B'));
    expect(res.advanced).toBe(1);
    // the per-lead cap took effect: Touch-2/2 is the FINAL touch — final-touch board treatment (Urgent +
    // follow-up-due + "FINAL touch"), NOT sequence-done/None. The "/2" in the heading proves the per-lead max drove it.
    expect(mPostWork).toHaveBeenCalledWith('iss_1', expect.stringContaining('PM — Touch 2/2 · FINAL touch · due now'), expect.any(String));
    expect(mAddLabel).toHaveBeenCalledWith('iss_1', 'follow-up-due');
    expect(mAddLabel).not.toHaveBeenCalledWith('iss_1', 'sequence-done');
  });
});

// A LinkedIn (social) follow-up has NO Gmail step: it generates + QAs the copy, posts it to the board
// (the only delivery surface — the operator sends by hand), and advances on the EMIT clock (now + cadence) since
// there's no detectable send. It must touch NO Gmail / recipient / email-cap path.
describe('runFollowups — LinkedIn/X social follow-ups (board-only, emit clock, no Gmail)', () => {
  const socialDue = (o: Partial<{ touchNumber: number; maxTouches: number; cadenceDays: number | null }> = {}) => ({
    contactId: 'c1', channel: 'linkedin',
    touchNumber: o.touchNumber ?? 1, maxTouches: o.maxTouches ?? 3,
    hooksUsed: ['new-leader'], gmailThreadId: null, nextTouchDueAt: '2026-06-20T09:00:00Z',
    lifecycleStage: 'sent', cadenceDays: o.cadenceDays === undefined ? null : o.cadenceDays,
    contact: { apolloContactId: 'apc1', fullName: 'Jordan M.', title: 'VP', assignedChannel: 'linkedin', assignedHookId: 'new-leader', company: 'Northwind Labs', triggerSignal: 'new VP of Marketing', icpFitRationale: 'fit' },
  });
  const socialPkg = (hookId = 'dirty-crm') => [{ apolloContactId: 'apc1', drafts: [{ apolloContactId: 'apc1', channel: 'linkedin', hookId, variantId: 'followup-t2', isFollowup: true, touchNumber: 2, subject: null, body: 'short linkedin note', proofClaimsUsed: [], prospectSources: [] }] }];

  it('Phase B: generates + posts to the board, stages NO Gmail draft, advances on a NON-null emit clock', async () => {
    mDue.mockResolvedValue([socialDue({ touchNumber: 1 })]);
    mDraftFollowup.mockResolvedValue(socialPkg());
    const res = await runFollowups(cfg('B'));
    expect(res.advanced).toBe(1);
    expect(res.staged).toBe(0); // no Gmail draft
    expect(res.socialPosted).toBe(1);
    // NO Gmail / recipient / email-cap path touched (the no-send invariant for social)
    expect(mCreate).not.toHaveBeenCalled();
    expect(mThreadHeaders).not.toHaveBeenCalled();
    expect(mWorkEmail).not.toHaveBeenCalled();
    expect(mRecordStaged).not.toHaveBeenCalled();
    expect(mSetDraftId).not.toHaveBeenCalled();
    // persisted as a record (not_sent — no Gmail draft; must NOT count as an approved social draft), channel linkedin, no subject
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ channel: 'linkedin', send_status: 'not_sent', subject: null, touch_number: 2 }));
    // emit clock: a non-null next due-date (NOT the null email-staging clock that would stall a social campaign)
    const advArg = mAdvance.mock.calls[0]![0] as { nextTouchDueAt: string | null };
    expect(advArg.nextTouchDueAt).toEqual(expect.any(String));
    // board surfacing: the copy is posted + the card floats to the top of In Sequence
    expect(mPostWork).toHaveBeenCalledWith('iss_1', expect.stringContaining('Drafter — Touch 2/3'), expect.stringContaining('short linkedin note'));
    expect(mSetPriority).toHaveBeenCalledWith('iss_1', 1);
    expect(mAddLabel).toHaveBeenCalledWith('iss_1', 'follow-up-due');
  });

  it('the PM reminder uses LinkedIn language (not "in your inbox" / "re-anchors on your send")', async () => {
    mDue.mockResolvedValue([socialDue({ touchNumber: 1 })]);
    mDraftFollowup.mockResolvedValue(socialPkg());
    await runFollowups(cfg('B'));
    const reminder = mPostWork.mock.calls.find((c) => /Recommended next touch/.test(String(c[1])));
    expect(reminder).toBeTruthy();
    expect(String(reminder![2])).toMatch(/on LinkedIn/);
    expect(String(reminder![2])).not.toMatch(/in your inbox|re-anchors on your send/);
  });

  it('run_state records the social touch as linkedinStaged (not emailDraftsStaged)', async () => {
    mDue.mockResolvedValue([socialDue({ touchNumber: 1 })]);
    mDraftFollowup.mockResolvedValue(socialPkg());
    await runFollowups(cfg('B'));
    expect(mClose).toHaveBeenCalledWith('run_1', expect.objectContaining({ emailDraftsStaged: 0, linkedinStaged: 1, xStaged: 0 }));
  });

  it('--dry-run social: rehearses + plans an emit clock, writes nothing', async () => {
    mDue.mockResolvedValue([socialDue({ touchNumber: 1 })]);
    mDraftFollowup.mockResolvedValue(socialPkg());
    const res = await runFollowups(cfg('B'), { dryRun: true });
    expect(res.planned).toBe(1);
    expect(mUpsert).not.toHaveBeenCalled();
    expect(mAdvance).not.toHaveBeenCalled();
    expect(mCreate).not.toHaveBeenCalled();
    expect(res.plans[0]!.nextDue).toEqual(expect.any(String)); // emit clock, not null
    expect(res.plans[0]!.threadId).toBeNull();
  });

  it('a social campaign whose Drafter returned ONLY an email draft is HELD — never posts email copy as a LinkedIn touch', async () => {
    mDue.mockResolvedValue([socialDue({ touchNumber: 1 })]);
    mDraftFollowup.mockResolvedValue(pkgWith()); // email-channel draft for a linkedin campaign
    const res = await runFollowups(cfg('B'));
    expect(res.held).toBe(1);
    expect(res.advanced).toBe(0);
    expect(mUpsert).not.toHaveBeenCalled(); // not persisted
    expect(mAdvance).not.toHaveBeenCalled(); // clock NOT advanced — retries next run
    expect(mPostWork).not.toHaveBeenCalled();
    expect(res.gaps.some((g) => /not produced on channel linkedin/.test(g))).toBe(true);
  });

  it('the FINAL social touch still advances on a NON-null emit clock (no null-the-final-touch regression)', async () => {
    mDue.mockResolvedValue([socialDue({ touchNumber: 2, maxTouches: 3 })]);
    mState.mockResolvedValue({ status: 'active', touchNumber: 2, maxTouches: 3, hooksUsed: ['new-leader'], nextTouchDueAt: '2026-06-20T09:00:00Z' });
    mDraftFollowup.mockResolvedValue([{ apolloContactId: 'apc1', drafts: [{ apolloContactId: 'apc1', channel: 'linkedin', hookId: 'x', variantId: 'followup-t3', isFollowup: true, touchNumber: 3, subject: null, body: 'final linkedin note', proofClaimsUsed: [], prospectSources: [] }] }]);
    const res = await runFollowups(cfg('B'));
    expect(res.advanced).toBe(1);
    const advArg = mAdvance.mock.calls[0]![0] as { nextTouchDueAt: string | null };
    expect(advArg.nextTouchDueAt).toEqual(expect.any(String)); // final touch is NOT nulled for social
    expect(mPostWork).toHaveBeenCalledWith('iss_1', expect.stringContaining('Touch 3/3 · FINAL touch'), expect.any(String));
  });

  it('an X-channel campaign is board-only, emit-clock, recorded as xStaged with "on X" reminder language', async () => {
    mDue.mockResolvedValue([{ ...socialDue({ touchNumber: 1 }), channel: 'x', contact: { ...socialDue().contact, assignedChannel: 'x' } }]);
    mDraftFollowup.mockResolvedValue([{ apolloContactId: 'apc1', drafts: [{ apolloContactId: 'apc1', channel: 'x', hookId: 'x', variantId: 'followup-t2', isFollowup: true, touchNumber: 2, subject: null, body: 'short x note', proofClaimsUsed: [], prospectSources: [] }] }]);
    const res = await runFollowups(cfg('B'));
    expect(res.advanced).toBe(1);
    expect(res.staged).toBe(0);
    expect(res.socialPosted).toBe(1);
    expect(mCreate).not.toHaveBeenCalled();
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ channel: 'x', send_status: 'not_sent' }));
    expect(mClose).toHaveBeenCalledWith('run_1', expect.objectContaining({ linkedinStaged: 0, xStaged: 1 }));
    const reminder = mPostWork.mock.calls.find((c) => /Recommended next touch/.test(String(c[1])));
    expect(String(reminder![2])).toMatch(/on X/);
  });
});

describe('runFollowups — learned context reaches the follow-up Drafter + QA (never null-context on live threads)', () => {
  it('loads learnings/playbook/hookPerformance/recentMemory and threads them into the ctx passed to draftFollowup and qa', async () => {
    const learnings = { version: 7, content: { operatorCoaching: ['never cite a stale trigger'] }, summary: 'v7' };
    const playbook = { version: 3, content: { note: 'prefer verified emails' }, summary: 'p3' };
    const hookPerf = [{ hookId: 'new-leader', staged: 10, replied: 3, replyRate: 0.3 }];
    const runMem = [{ runDate: '2026-06-30', accountsTouched: ['Northwind Labs'], hooksUsed: ['new-leader'] }];
    mLearnings.mockResolvedValue(learnings);
    mPlaybook.mockResolvedValue(playbook);
    mHookPerf.mockResolvedValue(hookPerf);
    mRunMemory.mockResolvedValue(runMem);
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);

    await runFollowups(cfg('B'));

    // the Drafter (draftFollowup) gets the coaching + playbook + proven-hook data
    const draftCtx = mDraftFollowup.mock.calls[0]![0] as any;
    expect(draftCtx.learnings).toEqual({ version: 7, content: learnings.content, summary: 'v7' });
    expect(draftCtx.apolloPlaybook).toEqual({ version: 3, content: playbook.content, summary: 'p3' });
    expect(draftCtx.hookPerformance).toEqual(hookPerf);
    expect(draftCtx.recentMemory).toEqual(runMem);
    // and so does QA — the follow-up draft is guardrail-checked WITH the operator's rules in context
    const qaCtx = mQa.mock.calls[0]![0] as any;
    expect(qaCtx.learnings).toEqual({ version: 7, content: learnings.content, summary: 'v7' });
    expect(qaCtx.apolloPlaybook).toEqual({ version: 3, content: playbook.content, summary: 'p3' });
  });

  it('degrades to the null-context behavior (a gap, never a throw) when a learned-context load fails', async () => {
    mLearnings.mockRejectedValue(new Error('supabase down'));
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);

    const res = await runFollowups(cfg('B'));

    expect(res.gaps.some((g) => /learnings load failed/i.test(g))).toBe(true);
    expect(res.advanced).toBe(1); // the follow-up still stages — a missing learning is not fatal
    const draftCtx = mDraftFollowup.mock.calls[0]![0] as any;
    expect(draftCtx.learnings).toBeNull();
  });
});

// The scheduler hydrates the campaign's SENT touches and threads them into BOTH the
// Drafter (draftFollowup opts.priorTouches) and QA (the lead's priorTouches) so a follow-up never repeats Touch-1.
describe('runFollowups — priorTouches reach the follow-up Drafter + QA', () => {
  const priorTouches = [
    { touchNumber: 1, channel: 'email', hookId: 'new-leader', subject: 'Your first 90 days as marketing ops lead', body: 'Hi Jordan, Brightwater Clean finds and fixes duplicate CRM records...' },
  ];

  it('hydrates getPriorTouches(contactId, touchBeingDrafted) and passes it to draftFollowup AND onto the lead QA sees', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);
    mPriorTouches.mockResolvedValue(priorTouches);
    await runFollowups(cfg('B'));

    // beforeTouch = the touch being drafted (d.touchNumber + 1 = 2): only STRICTLY-prior touches count — a
    // crashed run's persisted same-touch attempt must never feed back as "prior" (it would false-flag its own hook).
    expect(mPriorTouches).toHaveBeenCalledWith('c1', 2);
    // draftFollowup receives priorTouches in its opts (the 4th arg)
    expect(mDraftFollowup).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), expect.anything(),
      expect.objectContaining({ touchNumber: 2, excludeHooks: ['new-leader'], priorTouches }),
    );
    // and QA sees it on the lead (the 3rd arg to qa is [lead])
    const qaLeads = mQa.mock.calls[0]![2] as any[];
    expect(qaLeads[0].priorTouches).toEqual(priorTouches);
  });

  it('HOLDS when the prior-touch hydration read fails — QA must never gate follow-up copy blind', async () => {
    // With empty priorTouches, QA's repetition (g2) + conversation-grounding (g3) checks are silently vacuous,
    // so the blind-follow-up failure mode would sail through exactly when the read fails. Fail-safe: HOLD (one
    // run's delay), nothing generated/persisted/staged/advanced — the touch retries next run.
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);
    mPriorTouches.mockRejectedValue(new Error('drafts read 500'));
    const res = await runFollowups(cfg('B'));
    expect(res.held).toBe(1);
    expect(res.advanced).toBe(0);
    expect(res.staged).toBe(0);
    expect(mDraftFollowup).not.toHaveBeenCalled(); // never generate blind
    expect(mUpsert).not.toHaveBeenCalled(); // nothing persisted
    expect(mCreate).not.toHaveBeenCalled(); // nothing staged
    expect(mAdvance).not.toHaveBeenCalled(); // clock untouched — retries next run
    expect(res.gaps.some((g) => /prior-touch hydration failed — HELD/i.test(g))).toBe(true);
  });
});

// Follow-ups get the SAME revision cycle as Touch-1 (draft → qa → redraft → re-QA) before HOLDING, rather
// than a single-pass hard hold. HELD semantics + no-advance-on-hold are preserved.
describe('runFollowups — revision parity: one redraft + re-QA before holding', () => {
  // A QA result that REVISES the follow-up draft (fixable), naming the exact fix.
  const reviseFirst = (packages: any) => ({ passed: [], flagged: [], revisionRequests: [{ draft: packages[0].drafts[0], reason: 'repeats Touch-1 boilerplate — drop the re-intro' }], summary: 'revise' });
  const revisedDraft = { apolloContactId: 'apc1', channel: 'email', hookId: 'dirty-crm', variantId: 'followup-t2', isFollowup: true, touchNumber: 2, subject: 'fresh', body: 'fresh angle, no re-intro', proofClaimsUsed: [], prospectSources: [] };

  it('a REVISABLE follow-up is redrafted once, re-QA passes, and it STAGES (no hold)', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);
    // first QA → revise; redraft returns the fixed draft; second QA → pass
    mQa.mockReset()
      .mockImplementationOnce(async (_ctx, packages: any) => reviseFirst(packages))
      .mockImplementationOnce(async (_ctx, packages: any) => ({ passed: packages.flatMap((p: any) => p.drafts), flagged: [], revisionRequests: [], summary: 'ok' }));
    mRedraft.mockResolvedValue([revisedDraft]);

    // qaReviseRounds pinned to 1 — cfg() inherits loadConfig() from the shell env, so a stray
    // GTM_QA_REVISE_ROUNDS=2 in the environment would silently flip this test's meaning.
    const res = await runFollowups({ ...cfg('B'), qaReviseRounds: 1 });

    expect(mRedraft).toHaveBeenCalledTimes(1); // the ONE revision pass ran
    expect(mQa).toHaveBeenCalledTimes(2); // qa → re-qa
    expect(res.held).toBe(0);
    expect(res.advanced).toBe(1);
    expect(res.staged).toBe(1);
    // the REVISED body (not the original) is what was persisted + staged
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ body: 'fresh angle, no re-intro' }));
    // Telemetry — the rescue is surfaced on the run summary
    expect(res.qaRescuedByRevision).toBe(1);
  });

  it('a follow-up STILL failing after its one revision HOLDS — no persist/stage/advance', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);
    mQa.mockReset()
      .mockImplementationOnce(async (_ctx, packages: any) => reviseFirst(packages))
      .mockImplementationOnce(async () => ({ passed: [], flagged: [], revisionRequests: [], summary: 'still bad' })); // re-QA fails it
    mRedraft.mockResolvedValue([revisedDraft]);

    const res = await runFollowups({ ...cfg('B'), qaReviseRounds: 1 });

    expect(mRedraft).toHaveBeenCalledTimes(1); // exactly ONE revision, no re-loop
    expect(res.held).toBe(1);
    expect(res.advanced).toBe(0);
    expect(mUpsert).not.toHaveBeenCalled();
    expect(mCreate).not.toHaveBeenCalled();
    expect(mAdvance).not.toHaveBeenCalled();
    expect(res.gaps.some((g) => /after one revision/i.test(g))).toBe(true);
    expect(res.qaRescuedByRevision).toBe(0); // a still-failing draft is NOT a rescue
  });

  // A mid-revision agent throw degrades to the HOLD path — never an
  // advance, never a persist. (The nightly's abort semantics are pinned in pipeline-revise.test.ts; here the
  // caller's held() path is the observable surface.)
  it('a re-QA THROW mid-revision degrades to a HOLD — no persist/stage/advance', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);
    mQa.mockReset()
      .mockImplementationOnce(async (_ctx, packages: any) => reviseFirst(packages))
      .mockImplementationOnce(async () => { throw new Error('SDK 529 overloaded'); }); // re-QA infra failure
    mRedraft.mockResolvedValue([revisedDraft]);

    const res = await runFollowups({ ...cfg('B'), qaReviseRounds: 1 });

    expect(res.held).toBe(1);
    expect(res.advanced).toBe(0);
    expect(mUpsert).not.toHaveBeenCalled();
    expect(mCreate).not.toHaveBeenCalled();
    expect(mAdvance).not.toHaveBeenCalled(); // a hold never advances the clock
    expect(res.gaps.some((g) => /flagged by QA/i.test(g))).toBe(true);
  });

  it('a hard-FLAGGED follow-up (no revisionRequests) HOLDS without a redraft (unfixable)', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);
    mQa.mockReset().mockImplementation(async (_ctx, packages: any) => ({ passed: [], flagged: [{ draft: packages[0].drafts[0], reason: 'fabricated relationship claim' }], revisionRequests: [], summary: 'flag' }));

    const res = await runFollowups(cfg('B'));

    expect(mRedraft).not.toHaveBeenCalled(); // no revisable issue → straight hold
    expect(res.held).toBe(1);
    expect(mAdvance).not.toHaveBeenCalled();
  });

  // GTM_QA_REVISE_ROUNDS=2 gives a twice-failing follow-up exactly two redraft→re-QA rounds before the HOLD
  // (parity with the nightly). HOLD semantics unchanged — the clock never advances on a hold.
  it('knob=2 → a twice-failing follow-up gets exactly TWO revision rounds then HOLDS (no advance)', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);
    mQa.mockReset()
      .mockImplementationOnce(async (_ctx, packages: any) => reviseFirst(packages)) // first QA → revise
      .mockImplementationOnce(async () => ({ passed: [], flagged: [], revisionRequests: [], summary: 'still bad' })) // round-1 re-QA fails
      .mockImplementationOnce(async () => ({ passed: [], flagged: [], revisionRequests: [], summary: 'still bad' })); // round-2 re-QA fails
    mRedraft.mockResolvedValue([revisedDraft]);

    const res = await runFollowups({ ...cfg('B'), qaReviseRounds: 2 });

    expect(mRedraft).toHaveBeenCalledTimes(2); // exactly two rounds
    expect(mQa).toHaveBeenCalledTimes(3); // first QA + two re-QAs
    expect(res.held).toBe(1);
    expect(res.advanced).toBe(0);
    expect(mAdvance).not.toHaveBeenCalled(); // a hold never advances the clock
    expect(mUpsert).not.toHaveBeenCalled();
    expect(mCreate).not.toHaveBeenCalled();
    expect(res.gaps.some((g) => /after 2 revisions/i.test(g))).toBe(true);
  });

  it('knob=2 → a follow-up failing round 1 but passing round 2 is rescued: it stages + advances', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);
    mQa.mockReset()
      .mockImplementationOnce(async (_ctx, packages: any) => reviseFirst(packages)) // first QA → revise
      .mockImplementationOnce(async () => ({ passed: [], flagged: [], revisionRequests: [], summary: 'still bad' })) // round-1 re-QA fails
      .mockImplementationOnce(async (_ctx, packages: any) => ({ passed: packages.flatMap((p: any) => p.drafts), flagged: [], revisionRequests: [], summary: 'ok' })); // round-2 re-QA passes
    mRedraft.mockResolvedValue([revisedDraft]);

    const res = await runFollowups({ ...cfg('B'), qaReviseRounds: 2 });

    expect(mRedraft).toHaveBeenCalledTimes(2);
    expect(res.held).toBe(0);
    expect(res.advanced).toBe(1);
    expect(res.staged).toBe(1);
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ body: 'fresh angle, no re-intro' }));
    // Telemetry — the round-2 rescue is surfaced on the run summary, counted once despite two rounds
    expect(res.qaRescuedByRevision).toBe(1);
  });

  // The multi-round carry-forward machinery with >1 draft in the package
  // (synthetic — a real follow-up is single-variant, but qaWithRevision must stay correct for any package shape).
  it('knob=2 MIXED rounds (two-draft package): dA rescues in round 1, dB in round 2 — carry-forward machinery', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);
    const dA = { apolloContactId: 'apc1', channel: 'email', hookId: 'dirty-crm', variantId: 'fA', isFollowup: true, touchNumber: 2, subject: 'sA', body: 'A flawed', proofClaimsUsed: [], prospectSources: [] };
    const dB = { ...dA, variantId: 'fB', body: 'B flawed' };
    mDraftFollowup.mockResolvedValue([{ apolloContactId: 'apc1', drafts: [dA, dB] }]);
    mQa.mockReset()
      .mockImplementationOnce(async (_ctx, pkgs: any) => ({ passed: [], flagged: [], revisionRequests: pkgs[0].drafts.map((d: any) => ({ draft: d, reason: `r-${d.variantId}` })), summary: 'revise' }))
      // round-1 re-QA passes ONLY fA
      .mockImplementationOnce(async (_ctx, pkgs: any) => ({ passed: pkgs.flatMap((p: any) => p.drafts).filter((d: any) => d.variantId === 'fA'), flagged: [], revisionRequests: [], summary: 'r1' }))
      // round-2 re-QA passes everything handed
      .mockImplementationOnce(async (_ctx, pkgs: any) => ({ passed: pkgs.flatMap((p: any) => p.drafts), flagged: [], revisionRequests: [], summary: 'ok' }));
    // each redraft revises what it is given (identities preserved), appending '+rev'
    mRedraft.mockReset().mockImplementation(async (_ctx: any, revs: any[]) => revs.map((r: any) => ({ ...r.draft, body: `${r.draft.body}+rev` })));

    const res = await runFollowups({ ...cfg('B'), qaReviseRounds: 2 });

    // (a) round-2 redraft got ONLY the still-failing fB — a rescued draft is never redrafted again
    expect(mRedraft).toHaveBeenCalledTimes(2);
    expect((mRedraft.mock.calls[1]![1] as any[]).map((r: any) => r.draft.variantId)).toEqual(['fB']);
    // round-2 redraft's package view carries fA's ROUND-1 revised body, not the stale original
    const round2RedraftPkgs = mRedraft.mock.calls[1]![3] as any[];
    expect(round2RedraftPkgs.flatMap((p: any) => p.drafts).find((d: any) => d.variantId === 'fA').body).toBe('A flawed+rev');
    // (b) the round-2 re-QA package also contains fA's round-1 revised body (the latestByKey accumulator)
    const round2QaPkgs = mQa.mock.calls[2]![1] as any[];
    expect(round2QaPkgs.flatMap((p: any) => p.drafts).find((d: any) => d.variantId === 'fA').body).toBe('A flawed+rev');
    // (c) BOTH revised bodies (and only those) persist + stage — no duplicates, no stale originals
    expect(res.held).toBe(0);
    expect(res.advanced).toBe(1);
    expect(res.staged).toBe(2);
    expect(mUpsert).toHaveBeenCalledTimes(2);
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ body: 'A flawed+rev' }));
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ body: 'B flawed+rev+rev' }));
    // (d) both rescues counted exactly once each
    expect(res.qaRescuedByRevision).toBe(2);
  });
});

// The follow-up scheduler logs EVERY successfully-processed touch to ab_log so gtm_hook_performance sees
// Touch-2/3 hooks AND intake's reply reconciliation has a row to credit (otherwise a reply earned by a
// follow-up's fresh hook would be credited to Touch-1's row).
describe('runFollowups — writes an ab_log row per processed follow-up touch', () => {
  it('Phase B email: logs is_followup + touch_number + hook + variant, subject STORED STRIPPED (bare "idea", not "Re: idea")', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1 })]); // staged subject is "Re: idea"
    const res = await runFollowups(cfg('B'));
    expect(res.staged).toBe(1);
    // guarded on the touch identity, then logged AFTER the stage succeeded
    expect(mAbLogExists).toHaveBeenCalledWith({ contactId: 'c1', channel: 'email', touchNumber: 2, variantId: 'followup-t2' });
    expect(mAppendAbLog).toHaveBeenCalledWith(expect.objectContaining({
      contact_id: 'c1',
      run_id: 'run_1',
      channel: 'email',
      hook_id: 'dirty-crm',
      variant_id: 'followup-t2',
      is_followup: true,
      touch_number: 2,
      // CRITICAL: stored STRIPPED so intake's reconcileEmailReplyOutcome (which matches stripReplyPrefix(reply))
      // credits THIS touch — Touch-1's row carries the same "idea", and the reconciler's staged_at-desc pick
      // lands on the most-recent (Touch-2) row. A stored "Re: idea" would never match a "idea" lookup.
      subject: 'idea',
    }));
    // sent_at is NOT stamped at staging (staging ≠ send); intake stamps it on the operator's real send (migration 0022).
    expect((mAppendAbLog.mock.calls[0]![0] as any).sent_at).toBeUndefined();
  });

  it('IDEMPOTENT: a crash-rescan of an alreadyStaged touch whose ab_log row exists does NOT double-log', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);
    mUpsert.mockResolvedValue({ id: 'd1', gmailDraftId: 'gd_existing' }); // draft already staged on a prior run
    mAbLogExists.mockResolvedValue(true); // and its ab_log row already exists
    const res = await runFollowups(cfg('B'));
    expect(res.advanced).toBe(1);
    expect(mAbLogExists).toHaveBeenCalledWith(expect.objectContaining({ contactId: 'c1', touchNumber: 2 }));
    expect(mAppendAbLog).not.toHaveBeenCalled(); // guarded — no duplicate row
  });

  it('BEST-EFFORT: an ab_log write failure is a gap, never a hold — the touch still stages + advances', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1 })]);
    mAppendAbLog.mockRejectedValue(new Error('ab_log insert 500'));
    const res = await runFollowups(cfg('B'));
    expect(res.staged).toBe(1); // the email is in the mailbox
    expect(res.advanced).toBe(1); // and the clock advanced — the log is downstream + best-effort
    expect(res.held).toBe(0);
    expect(res.gaps.some((g) => /ab_log write failed/i.test(g))).toBe(true);
  });

  it('social (LinkedIn): logs the touch with channel linkedin + null subject (no email subject to store)', async () => {
    const socialDue = { contactId: 'c1', channel: 'linkedin', touchNumber: 1, maxTouches: 3, hooksUsed: ['new-leader'], gmailThreadId: null, nextTouchDueAt: '2026-06-20T09:00:00Z', lifecycleStage: 'sent', cadenceDays: null, contact: { apolloContactId: 'apc1', fullName: 'Jordan M.', title: 'VP', assignedChannel: 'linkedin', assignedHookId: 'new-leader', company: 'Northwind Labs', triggerSignal: 'new VP of Marketing', icpFitRationale: 'fit' } };
    mDue.mockResolvedValue([socialDue]);
    mDraftFollowup.mockResolvedValue([{ apolloContactId: 'apc1', drafts: [{ apolloContactId: 'apc1', channel: 'linkedin', hookId: 'dirty-crm', variantId: 'followup-t2', isFollowup: true, touchNumber: 2, subject: null, body: 'short linkedin note', proofClaimsUsed: [], prospectSources: [] }] }]);
    const res = await runFollowups(cfg('B'));
    expect(res.socialPosted).toBe(1);
    expect(mAppendAbLog).toHaveBeenCalledWith(expect.objectContaining({ channel: 'linkedin', hook_id: 'dirty-crm', variant_id: 'followup-t2', is_followup: true, touch_number: 2, subject: null }));
  });

  it('Phase A email: logs the touch (subject stripped from the model subject) even though nothing staged', async () => {
    mDue.mockResolvedValue([due({ touchNumber: 1 })]); // Phase A → dr.subject "fresh subject" (no thread)
    const res = await runFollowups(cfg('A'));
    expect(res.advanced).toBe(1);
    expect(res.staged).toBe(0);
    expect(mAppendAbLog).toHaveBeenCalledWith(expect.objectContaining({ channel: 'email', is_followup: true, touch_number: 2, subject: 'fresh subject' }));
  });

  it('does NOT log when the touch HELD before persist (a QA flag never produces an ab_log row)', async () => {
    mDue.mockResolvedValue([due()]);
    mQa.mockResolvedValue({ passed: [], flagged: [{ draft: pkgWith()[0]!.drafts[0], reason: 'tone' }], revisionRequests: [], summary: 'flagged' });
    const res = await runFollowups(cfg('B'));
    expect(res.held).toBe(1);
    expect(mAppendAbLog).not.toHaveBeenCalled();
  });

  it('SAFETY: --dry-run logs NOTHING to ab_log (symmetric with the rest of the write-free guarantee)', async () => {
    mDue.mockResolvedValue([due()]);
    const res = await runFollowups(cfg('B'), { dryRun: true });
    expect(res.planned).toBe(1);
    expect(mAbLogExists).not.toHaveBeenCalled();
    expect(mAppendAbLog).not.toHaveBeenCalled();
  });
});
