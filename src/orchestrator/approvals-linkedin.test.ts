// LinkedIn ignition — the social analogue of intake's email send-reconciler, driven by an operator
// `linkedin-sent` DECLARATION (a LinkedIn DM leaves no inbox trace to detect). Tests linkedinSentGestureFor
// (gesture parsing) and reconcileLinkedinSends (the insert-once guard, the prepared gate, the ignite + board
// move). Every Supabase + Linear call is mocked — nothing leaves the process.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../integrations/supabase', () => ({
  getContactByLinearIssueId: vi.fn(),
  getCampaignState: vi.fn(),
  markSocialDraftSent: vi.fn(),
  stampAbLogSentFromDrafts: vi.fn().mockResolvedValue(1),
  countApprovedSocialDrafts: vi.fn(),
  countUnsentSocialDrafts: vi.fn(),
  igniteOrAnchorCampaign: vi.fn(),
  advanceLifecycleStage: vi.fn(),
  // Imported by the module / CreditAccountant but never invoked in these tests — inert stubs.
  getApprovedEmailDraftsForContact: vi.fn(),
  setApprovalForContact: vi.fn(),
  setDraftGmailDraftId: vi.fn(),
  setDraftGmailThreadId: vi.fn(),
  setContactRevealedIdentity: vi.fn(),
  getContactDossier: vi.fn(),
  getApprovedSocialDraftsForContact: vi.fn(),
  updateAbLogOutcome: vi.fn(),
  getEmailStagingBudget: vi.fn(),
  recordStagedEmail: vi.fn(),
  stopCampaign: vi.fn(),
  getDispositionContext: vi.fn(),
  getMonthlyCreditsSpent: vi.fn().mockResolvedValue(0),
  recordCreditSpend: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../integrations/gmail', () => ({ createDraft: vi.fn() }));
vi.mock('../integrations/apollo', () => ({ enrichEmail: vi.fn() }));

import { linkedinSentGestureFor, reconcileLinkedinSends } from './approvals';
import {
  getContactByLinearIssueId,
  getCampaignState,
  markSocialDraftSent,
  stampAbLogSentFromDrafts,
  countUnsentSocialDrafts,
  igniteOrAnchorCampaign,
  advanceLifecycleStage,
} from '../integrations/supabase';
import type { TeamIssueSignal } from '../integrations/linear';
import { loadConfig, type Config } from '../config';

const mGetContact = getContactByLinearIssueId as unknown as ReturnType<typeof vi.fn>;
const mGetState = getCampaignState as unknown as ReturnType<typeof vi.fn>;
const mFlip = markSocialDraftSent as unknown as ReturnType<typeof vi.fn>;
const mCount = countUnsentSocialDrafts as unknown as ReturnType<typeof vi.fn>;
const mIgnite = igniteOrAnchorCampaign as unknown as ReturnType<typeof vi.fn>;
const mAdvance = advanceLifecycleStage as unknown as ReturnType<typeof vi.fn>;
const mStampSent = stampAbLogSentFromDrafts as unknown as ReturnType<typeof vi.fn>;

const cfg = (): Config => ({ ...loadConfig(), rolloutPhase: 'B', cadenceDays: 6, followupMaxTouches: 3 });

const issue = (o: Partial<TeamIssueSignal> = {}): TeamIssueSignal => ({
  id: 'iss1', identifier: 'GTM-1', title: 'Acme', stateName: 'Staged', stateType: 'started',
  labels: [], comments: [], ...o,
});
const label = (name: string) => ({ id: `l-${name}`, name });
const comment = (body: string, createdAt = '2026-06-28T00:00:00Z') => ({ body, createdAt, userName: 'operator' });

const fakeCoordinator = () => ({
  transition: vi.fn().mockResolvedValue(undefined),
  setPriority: vi.fn().mockResolvedValue(undefined),
  postWork: vi.fn().mockResolvedValue(true),
});

beforeEach(() => {
  for (const m of [mGetContact, mGetState, mFlip, mCount, mIgnite, mAdvance, mStampSent]) m.mockReset();
  mGetContact.mockResolvedValue({ id: 'c1', status: 'approved' });
  mGetState.mockResolvedValue(null);
  mFlip.mockResolvedValue(1);
  mStampSent.mockResolvedValue(1);
  mCount.mockResolvedValue(1); // prepared: an approved_to_send LinkedIn draft exists (the gate reads this)
  mIgnite.mockResolvedValue({ ignited: true, anchored: true, cadenceDays: 6 });
  mAdvance.mockResolvedValue(1);
});

describe('linkedinSentGestureFor — declaration parsing', () => {
  it('detects the `linkedin-sent` label', () => {
    expect(linkedinSentGestureFor(issue({ labels: [label('linkedin-sent')] }))).toBe(true);
  });
  it('detects a `linkedin-sent` comment (and a "linkedin sent" spacing variant)', () => {
    expect(linkedinSentGestureFor(issue({ comments: [comment('linkedin-sent')] }))).toBe(true);
    expect(linkedinSentGestureFor(issue({ comments: [comment('linkedin sent — done by hand')] }))).toBe(true);
  });
  it('the `linkedin` CHANNEL label is NOT a send declaration', () => {
    expect(linkedinSentGestureFor(issue({ labels: [label('linkedin')] }))).toBe(false);
  });
  it('an agent post mentioning linkedin-sent is ignored (AGENT_HEADING filter)', () => {
    expect(linkedinSentGestureFor(issue({ comments: [comment('**PM — note**\n\nlinkedin-sent label applied')] }))).toBe(false);
  });
  it('no gesture → false', () => {
    expect(linkedinSentGestureFor(issue({ labels: [label('staged')], comments: [comment('looks good')] }))).toBe(false);
  });
});

describe('reconcileLinkedinSends — ignite + board move, gated', () => {
  const run = async (i: TeamIssueSignal, handled: Set<string> = new Set()) => {
    const coord = fakeCoordinator();
    const gaps: string[] = [];
    const out = await reconcileLinkedinSends([i], coord as never, cfg(), gaps, handled);
    return { out, coord, gaps };
  };

  it('happy path: fresh contact + prepared LinkedIn draft → ignites, advances lifecycle, flips the draft, moves Staged→In Sequence', async () => {
    const { out, coord } = await run(issue({ labels: [label('linkedin-sent')] }));
    expect(mCount).toHaveBeenCalledWith('c1', 'linkedin'); // channel-scoped prepared gate
    expect(mIgnite).toHaveBeenCalledWith(expect.objectContaining({ contactId: 'c1', channel: 'linkedin', gmailThreadId: null, cadenceDays: 6, maxTouches: 3 }));
    expect(mFlip).toHaveBeenCalledWith('c1', 'linkedin', expect.any(String)); // channel-scoped flip
    expect(mStampSent).toHaveBeenCalledWith('c1', 'linkedin'); // 0022 — mirror the declared send onto ab_log.sent_at
    expect(mAdvance).toHaveBeenCalledWith('c1', 'sent');
    expect(coord.transition).toHaveBeenCalledWith('iss1', 'In Sequence');
    expect(coord.setPriority).toHaveBeenCalledWith('iss1', 3);
    expect(coord.postWork).toHaveBeenCalledTimes(1);
    expect(out).toEqual([{ identifier: 'GTM-1', title: 'Acme', ignited: true }]);
  });

  it('ORDER: ignite happens BEFORE the irreversible draft flip (no strand on a transient ignite failure)', async () => {
    const order: string[] = [];
    mIgnite.mockImplementation(async () => { order.push('ignite'); return { ignited: true, anchored: true, cadenceDays: 6 }; });
    mFlip.mockImplementation(async () => { order.push('flip'); return 1; });
    await run(issue({ labels: [label('linkedin-sent')] }));
    expect(order).toEqual(['ignite', 'flip']);
  });

  it('INSERT-ONCE: an already-ignited campaign (touch_number>0) is a no-op — no count, no ignite, no flip, no board move', async () => {
    mGetState.mockResolvedValue({ status: 'active', touchNumber: 1, maxTouches: 3, hooksUsed: [], nextTouchDueAt: null });
    const { out, coord } = await run(issue({ labels: [label('linkedin-sent')] }));
    expect(mCount).not.toHaveBeenCalled();
    expect(mIgnite).not.toHaveBeenCalled();
    expect(mFlip).not.toHaveBeenCalled();
    expect(coord.transition).not.toHaveBeenCalled();
    expect(out).toEqual([]);
  });

  it('a re-engaged reset (touch_number===0) IS allowed to re-ignite', async () => {
    mGetState.mockResolvedValue({ status: 'active', touchNumber: 0, maxTouches: 3, hooksUsed: [], nextTouchDueAt: null });
    await run(issue({ labels: [label('linkedin-sent')] }));
    expect(mIgnite).toHaveBeenCalledWith(expect.objectContaining({ channel: 'linkedin' }));
  });

  it('PREPARED gate (channel-scoped): no prepared LinkedIn draft → no ignite, no flip (a stray gesture never starts a sequence)', async () => {
    mCount.mockResolvedValue(0);
    const { out, coord } = await run(issue({ labels: [label('linkedin-sent')] }));
    expect(mIgnite).not.toHaveBeenCalled();
    expect(mFlip).not.toHaveBeenCalled();
    expect(coord.transition).not.toHaveBeenCalled();
    expect(out).toEqual([]);
  });

  it('no gesture → not even a contact lookup', async () => {
    const { out } = await run(issue({ labels: [label('staged')] }));
    expect(mGetContact).not.toHaveBeenCalled();
    expect(out).toEqual([]);
  });

  it('a card already handled by a disposition this run is skipped (defense in depth)', async () => {
    const { out } = await run(issue({ id: 'iss1', labels: [label('linkedin-sent')] }), new Set(['iss1']));
    expect(mGetContact).not.toHaveBeenCalled();
    expect(out).toEqual([]);
  });

  it('non-prospect ticket (no contact) → skipped', async () => {
    mGetContact.mockResolvedValue(null);
    const { out } = await run(issue({ labels: [label('linkedin-sent')] }));
    expect(mIgnite).not.toHaveBeenCalled();
    expect(out).toEqual([]);
  });

  it('the operator workflow: a card already in In Sequence (moved by hand) ignites AND gets the confirmation post + Medium priority', async () => {
    const { out, coord } = await run(issue({ stateName: 'In Sequence', labels: [label('linkedin-sent')] }));
    expect(mIgnite).toHaveBeenCalled();
    expect(coord.transition).toHaveBeenCalledWith('iss1', 'In Sequence'); // no-op (already there) but harmless
    expect(coord.setPriority).toHaveBeenCalledWith('iss1', 3);
    expect(coord.postWork).toHaveBeenCalledTimes(1);
    expect(out).toEqual([{ identifier: 'GTM-1', title: 'Acme', ignited: true }]);
  });

  it('a gesture on a NON-movable card (e.g. Replied) ignites but does NOT clobber the column', async () => {
    const { out, coord, gaps } = await run(issue({ stateName: 'Replied', labels: [label('linkedin-sent')] }));
    expect(mIgnite).toHaveBeenCalled();
    expect(coord.transition).not.toHaveBeenCalled();
    expect(coord.setPriority).not.toHaveBeenCalled();
    expect(gaps.some((g) => /left in place/.test(g))).toBe(true);
    expect(out).toEqual([{ identifier: 'GTM-1', title: 'Acme', ignited: true }]);
  });

  it('a concurrent-ignite no-op (ignited:false) records but performs no flip / advance / board move', async () => {
    mIgnite.mockResolvedValue({ ignited: false, anchored: false, cadenceDays: 6 });
    const { out, coord } = await run(issue({ labels: [label('linkedin-sent')] }));
    expect(mFlip).not.toHaveBeenCalled();
    expect(coord.transition).not.toHaveBeenCalled();
    expect(mAdvance).not.toHaveBeenCalled();
    expect(out).toEqual([{ identifier: 'GTM-1', title: 'Acme', ignited: false }]);
  });

  it('ignition failure is isolated to a gap (pass continues, no flip)', async () => {
    mIgnite.mockRejectedValue(new Error('db down'));
    const { out, gaps } = await run(issue({ labels: [label('linkedin-sent')] }));
    expect(mFlip).not.toHaveBeenCalled();
    expect(out).toEqual([]);
    expect(gaps.some((g) => /LinkedIn ignition failed/.test(g))).toBe(true);
  });

  it('a board-move failure is isolated — the ignition (record) survives + a gap logs', async () => {
    const coord = fakeCoordinator();
    coord.transition.mockRejectedValue(new Error('linear down'));
    const gaps: string[] = [];
    const out = await reconcileLinkedinSends([issue({ labels: [label('linkedin-sent')] })], coord as never, cfg(), gaps, new Set());
    expect(mIgnite).toHaveBeenCalled();
    expect(mFlip).toHaveBeenCalled();
    expect(out).toEqual([{ identifier: 'GTM-1', title: 'Acme', ignited: true }]);
    expect(gaps.some((g) => /board move \(LinkedIn\) failed/.test(g))).toBe(true);
  });

  it('a lifecycle-advance failure is isolated — ignited:true survives + a gap logs', async () => {
    mAdvance.mockRejectedValue(new Error('lifecycle down'));
    const { out, gaps } = await run(issue({ labels: [label('linkedin-sent')] }));
    expect(out).toEqual([{ identifier: 'GTM-1', title: 'Acme', ignited: true }]);
    expect(gaps.some((g) => /lifecycle advance \(LinkedIn\) failed/.test(g))).toBe(true);
  });
});
