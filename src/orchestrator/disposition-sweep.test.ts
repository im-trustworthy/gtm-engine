// sweepDispositions orchestration: get exhausted-and-elapsed candidates → CAS-flip (the idempotency
// barrier) → surface the PM's 3 options on the card. Pins the flip-then-surface ordering, the CAS-miss skip (no
// duplicate comment), the no-card flip-but-don't-count, and per-candidate failure isolation. The DB readers + the
// CAS are unit-tested in supabase.test.ts; here only the two are mocked so the glue is exercised in isolation.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mGet, mMark, mGrace, mResolve } = vi.hoisted(() => ({ mGet: vi.fn(), mMark: vi.fn(), mGrace: vi.fn(), mResolve: vi.fn() }));
vi.mock('../integrations/supabase', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../integrations/supabase')>()),
  getCampaignsAwaitingDisposition: mGet,
  markCampaignNeedsDisposition: mMark,
  getCampaignsNeedingGrace: mGrace,
  resolveDisposition: mResolve,
}));

import { sweepDispositions, sweepDispositionGrace } from './pipeline';
import { makeRunContext } from '../testkit/fixtures';

const NOW = '2026-06-26T07:00:00.000Z';
const cand = (o: Record<string, unknown> = {}) => ({
  contactId: 'c1', linearIssueId: 'iss_1', touchNumber: 3, maxTouches: 3, tier: 'A',
  fullName: 'Jordan M.', account: 'Northwind Labs', reEngageMonths: 2, reEngageRationale: null, ...o,
});
const fakeCoord = () => ({ surfaceDisposition: vi.fn().mockResolvedValue(true) });
// a fuller fake for the grace path (enactDisposition drives these). listSignals defaults to [] so the grace's
// gesture-deferral read is a no-op unless a test supplies board signals.
const fakeEnactCoord = (signals: unknown[] = []) => ({
  transition: vi.fn().mockResolvedValue(undefined), setPriority: vi.fn().mockResolvedValue(undefined),
  addLabel: vi.fn().mockResolvedValue(true), removeLabel: vi.fn().mockResolvedValue(true), postWork: vi.fn().mockResolvedValue(true),
  listSignals: vi.fn().mockResolvedValue(signals),
});
// A minimal TeamIssueSignal carrying a disp-* gesture COMMENT (the real dispositionGestureFor parses it).
const gestureSignal = (id: string, body = 'disp-close') => ({
  id, identifier: 'GTM-1', title: 'Northwind Labs', stateName: 'In Sequence', priority: 1,
  labels: [], comments: [{ body, createdAt: '2026-06-26T09:00:00.000Z', userName: 'operator' }],
});

beforeEach(() => {
  mGet.mockReset();
  mMark.mockReset();
  mGrace.mockReset();
  mResolve.mockReset();
});

describe('sweepDispositions — surfacing orchestration', () => {
  it('flips a candidate then surfaces the PM 3 options on its card; counts it', async () => {
    mGet.mockResolvedValue([cand()]);
    mMark.mockResolvedValue(1);
    const coord = fakeCoord();
    const n = await sweepDispositions(makeRunContext(), coord as never, NOW);
    expect(n).toBe(1);
    expect(mMark).toHaveBeenCalledWith('c1', 3); // CAS guarded on the read touch_number
    expect(coord.surfaceDisposition).toHaveBeenCalledWith('iss_1', expect.stringContaining('PM — Sequence exhausted'), expect.stringContaining('RECOMMENDED'));
  });

  it('a CAS miss (flip returns 0 — already surfaced or a reply stopped it) → NO comment, not counted', async () => {
    mGet.mockResolvedValue([cand()]);
    mMark.mockResolvedValue(0);
    const coord = fakeCoord();
    const n = await sweepDispositions(makeRunContext(), coord as never, NOW);
    expect(n).toBe(0);
    expect(coord.surfaceDisposition).not.toHaveBeenCalled();
  });

  it('an unticketed campaign is flipped but NOT surfaced — logged, not counted (grace still applies)', async () => {
    mGet.mockResolvedValue([cand({ linearIssueId: null })]);
    mMark.mockResolvedValue(1);
    const coord = fakeCoord();
    const ctx = makeRunContext();
    const n = await sweepDispositions(ctx, coord as never, NOW);
    expect(n).toBe(0);
    expect(coord.surfaceDisposition).not.toHaveBeenCalled();
    expect(ctx.runLog.some((g) => g.phase === 'disposition-sweep')).toBe(true);
  });

  it('isolates a per-candidate failure — one bad flip does not abort the rest', async () => {
    mGet.mockResolvedValue([cand({ contactId: 'bad' }), cand({ contactId: 'good', linearIssueId: 'iss_2' })]);
    mMark.mockImplementation(async (id: string) => {
      if (id === 'bad') throw new Error('db blip');
      return 1;
    });
    const coord = fakeCoord();
    const ctx = makeRunContext();
    const n = await sweepDispositions(ctx, coord as never, NOW);
    expect(n).toBe(1); // the good one still surfaced
    expect(coord.surfaceDisposition).toHaveBeenCalledWith('iss_2', expect.any(String), expect.any(String));
    expect(ctx.runLog.some((g) => g.message.includes('bad'))).toBe(true);
  });
});

describe('sweepDispositionGrace — the 7-day auto-grace', () => {
  const graceCtx = (o: Record<string, unknown> = {}) => ({ contactId: 'c1', status: 'needs_disposition', tier: 'A', reEngageMonths: 1, account: 'Northwind Labs', linearIssueId: 'iss_1', ...o });

  it('graceDays<=0 is OFF — reads nothing, applies nothing', async () => {
    const n = await sweepDispositionGrace(makeRunContext(), fakeEnactCoord() as never, NOW, 0);
    expect(n).toBe(0);
    expect(mGrace).not.toHaveBeenCalled();
  });

  it('computes the before-window from graceDays and auto-applies the recommendation (A-tier → Timeout)', async () => {
    mGrace.mockResolvedValue([graceCtx()]);
    mResolve.mockResolvedValue(1); // the CAS flips
    const coord = fakeEnactCoord();
    const ctx = makeRunContext();
    const n = await sweepDispositionGrace(ctx, coord as never, NOW, 7);
    expect(n).toBe(1);
    // before = NOW - 7d
    expect(mGrace).toHaveBeenCalledWith('2026-06-19T07:00:00.000Z');
    // A-tier → recommendDisposition = timeout → enact moves the card to Timeout + posts the auto note
    expect(mResolve).toHaveBeenCalledWith(expect.objectContaining({ contactId: 'c1', kind: 'timeout' }));
    expect(coord.transition).toHaveBeenCalledWith('iss_1', 'Timeout');
    expect(coord.postWork).toHaveBeenCalledWith('iss_1', expect.any(String), expect.stringContaining('auto-applied'));
    expect(ctx.exhaustionLedger).toEqual([]); // a Timeout is a nurture, not a no-response failure → no ledger entry
  });

  it('an untiered campaign auto-CLOSES after the grace (not a warm account) + writes ONE exhaustion-ledger close entry', async () => {
    mGrace.mockResolvedValue([graceCtx({ tier: null, reEngageMonths: null })]);
    mResolve.mockResolvedValue(1);
    const coord = fakeEnactCoord();
    const ctx = makeRunContext();
    await sweepDispositionGrace(ctx, coord as never, NOW, 7);
    expect(mResolve).toHaveBeenCalledWith(expect.objectContaining({ kind: 'close' }));
    expect(coord.transition).toHaveBeenCalledWith('iss_1', 'Held');
    expect(ctx.exhaustionLedger).toEqual([{ branch: 'close', outcome: 'no_response_untiered_closed', account: 'Northwind Labs', accountTier: null }]);
  });

  it('a CAS miss (the operator gesture beat the grace) → not counted, no board move', async () => {
    mGrace.mockResolvedValue([graceCtx()]);
    mResolve.mockResolvedValue(0); // already resolved by a gesture
    const coord = fakeEnactCoord();
    const n = await sweepDispositionGrace(makeRunContext(), coord as never, NOW, 7);
    expect(n).toBe(0);
    expect(coord.transition).not.toHaveBeenCalled();
  });

  // The grace and the gesture-enactor (approvals) run on different crons; a Friday-night disp-* gesture would
  // be silently overridden if the weekend grace auto-applied the recommendation first. The grace DEFERS any card that already carries an unconsumed disp-* gesture, so the gesture stays durable.
  it('DEFERS a card carrying an unconsumed disp-* gesture — no auto-apply, gesture stays durable', async () => {
    mGrace.mockResolvedValue([graceCtx()]); // this card is past the grace window
    const coord = fakeEnactCoord([gestureSignal('iss_1', 'disp-close')]); // ...but the operator already dropped a gesture
    const ctx = makeRunContext();
    const n = await sweepDispositionGrace(ctx, coord as never, NOW, 7);
    expect(n).toBe(0); // NOT auto-resolved
    expect(mResolve).not.toHaveBeenCalled(); // the row stays needs_disposition → approvals will enact the gesture
    expect(coord.transition).not.toHaveBeenCalled();
    expect(ctx.runLog.some((g) => g.phase === 'disposition-grace' && g.message.includes('grace deferred'))).toBe(true);
  });

  it('a card with NO gesture still auto-applies (the anti-babysit default is preserved)', async () => {
    mGrace.mockResolvedValue([graceCtx()]);
    mResolve.mockResolvedValue(1);
    // A gesture on a DIFFERENT card must not shield this one.
    const coord = fakeEnactCoord([gestureSignal('some_other_issue', 'disp-timeout')]);
    const n = await sweepDispositionGrace(makeRunContext(), coord as never, NOW, 7);
    expect(n).toBe(1);
    expect(coord.transition).toHaveBeenCalledWith('iss_1', 'Timeout');
  });

  it('a listSignals failure degrades to no-deferral (grace still runs — never blocks the default)', async () => {
    mGrace.mockResolvedValue([graceCtx()]);
    mResolve.mockResolvedValue(1);
    const coord = fakeEnactCoord();
    coord.listSignals = vi.fn().mockRejectedValue(new Error('linear down'));
    const ctx = makeRunContext();
    const n = await sweepDispositionGrace(ctx, coord as never, NOW, 7);
    expect(n).toBe(1); // proceeded without the gesture-deferral read
    expect(ctx.runLog.some((g) => g.message.includes('board read failed'))).toBe(true);
  });
});
