// reEngagePhase: the timeout re-engage orchestration. Pins the pursue→reset, discard→close,
// the ≤2 cap (no AE call), the late-win skip (no re-pitch), the suppression hold, and the reset CAS-miss. The DB
// layer + qualifySegment are mocked so the branching is exercised in isolation (each is unit-tested elsewhere).

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mDue, mReset, mClose, mDefer, mDedupe, mStatus, mSupp, mQualify, mStranded, mRepark } = vi.hoisted(() => ({
  mDue: vi.fn(), mReset: vi.fn(), mClose: vi.fn(), mDefer: vi.fn(), mDedupe: vi.fn(), mStatus: vi.fn(), mSupp: vi.fn(), mQualify: vi.fn(),
  mStranded: vi.fn(), mRepark: vi.fn(),
}));
vi.mock('../integrations/supabase', () => ({
  getTimeoutCampaignsDue: mDue,
  reEngageReset: mReset,
  closeReEngageCampaign: mClose,
  deferReEngage: mDefer,
  upsertDedupe: mDedupe,
  setContactStatus: mStatus,
  findSuppression: mSupp,
  getStrandedReEngageResets: mStranded,
  reparkStrandedReEngage: mRepark,
}));
vi.mock('../pipeline/qualify', () => ({ qualifySegment: mQualify }));

import { reEngagePhase } from './re-engage';
import { makeRunContext } from '../testkit/fixtures';

const tc = (o: Record<string, unknown> = {}) => ({
  contactId: 'c1', apolloContactId: 'apc1', fullName: 'Jordan M.', title: 'VP', tier: 'A', reEngageCount: 0,
  hooksUsed: ['old-hook'], linearIssueId: 'iss_1', lifecycleStage: 'sent',
  account: { companyName: 'Northwind Labs', domain: 'northwind.example', vertical: 'b2b software', triggerSignal: 'old funding round', icpFitRationale: 'fit' },
  ...o,
});
const pursueLead = (apolloId = 'apc1', score = 80) => ({
  contact: { apolloContactId: apolloId, accountRef: 'c1', companyName: 'Northwind Labs', firstName: 'Jordan', maskedLastName: 'M.', title: 'VP', hasEmail: true, triggerSignal: 'FRESH CRM migration', signalSource: 'apollo', icpFitRationale: 'fit' },
  score, scoreBreakdown: { icpFit: 1, signalStrength: 1, timing: 1, reachability: 1, strategicValue: 1 },
  tier: 'A', disposition: 'pursue', assignedChannel: 'email', assignedHookId: 'new-hook', enrichmentNeed: 'not_needed', rationale: 'fresh',
});
/** A lead the AE actually EVALUATED but decided NOT to pursue (no fresh current trigger) — the genuine-discard
 *  path (fail-safe close), distinct from the AE omitting the candidate entirely (defer). */
const discardLead = (apolloId = 'apc1') => ({ ...pursueLead(apolloId, 30), disposition: 'discard', tier: 'D', rationale: 'no current trigger' });
const fakeCoord = () => ({
  transition: vi.fn().mockResolvedValue(undefined), removeLabel: vi.fn().mockResolvedValue(true),
  addLabel: vi.fn().mockResolvedValue(true), postWork: vi.fn().mockResolvedValue(true),
});

beforeEach(() => {
  for (const m of [mDue, mReset, mClose, mDefer, mDedupe, mStatus, mSupp, mQualify, mStranded, mRepark]) m.mockReset();
  mSupp.mockResolvedValue([]); // not suppressed by default
  mDedupe.mockResolvedValue({ id: 'd' });
  mStatus.mockResolvedValue(undefined);
  mStranded.mockResolvedValue([]); // no crash-stranded resets by default (self-heal)
  mDefer.mockResolvedValue(1); // deferReEngage succeeds by default
});

describe('reEngagePhase — timeout re-engage', () => {
  it('PURSUE: a fresh trigger → reset (count+1) + a re-qualified lead carrying the OLD hooks as the fresh-hook exclusion', async () => {
    mDue.mockResolvedValue([tc()]);
    mQualify.mockResolvedValue([pursueLead()]);
    mReset.mockResolvedValue(1);
    const res = await reEngagePhase(makeRunContext(), fakeCoord() as never);
    expect(res.reEngaged).toBe(1);
    expect(mReset).toHaveBeenCalledWith('c1', 1); // reEngageCount 0 → 1
    expect(res.pursued[0]).toMatchObject({ contactUuid: 'c1', hooksUsedForContact: ['old-hook'], contact: { triggerSignal: 'FRESH CRM migration' } });
    expect(res.accounts[0]).toMatchObject({ ref: 'c1', triggerSignal: 'FRESH CRM migration' }); // the fresh trigger carries onto the account
    expect(mQualify).toHaveBeenCalledWith(expect.anything(), expect.anything(), { directive: expect.stringContaining('RE-ENGAGEMENT MODE') });
  });

  it('DISCARD: the AE EVALUATED it and found no fresh trigger → close + Held board + re-armed suppression', async () => {
    mDue.mockResolvedValue([tc()]);
    mQualify.mockResolvedValue([discardLead('apc1')]); // the AE scored it → verdict = discard (genuine no-fresh-trigger)
    mClose.mockResolvedValue(1);
    const coord = fakeCoord();
    const res = await reEngagePhase(makeRunContext(), coord as never);
    expect(res.closed).toBe(1);
    expect(res.reEngaged).toBe(0);
    expect(mClose).toHaveBeenCalledWith('c1');
    expect(mReset).not.toHaveBeenCalled();
    expect(mDefer).not.toHaveBeenCalled(); // it WAS evaluated → close, not defer
    // a no-response close: re-arm the 30-day suppression + move the card to Held + sequence-done
    expect(mDedupe).toHaveBeenCalledWith(expect.objectContaining({ contact_id: 'c1', reason: 'contacted_within_30d' }));
    expect(coord.transition).toHaveBeenCalledWith('iss_1', 'Held');
    expect(coord.addLabel).toHaveBeenCalledWith('iss_1', 'sequence-done');
  });

  // An OMITTED candidate (the AE returned NO verdict for it) is DEFERRED, never irreversibly closed:
  // an omission is "not yet evaluated", not the "checked, no fresh trigger" the fail-safe close is for.
  it('OMITTED: the AE returns nothing at all for the candidate → DEFER (re-park forward), NOT close', async () => {
    mDue.mockResolvedValue([tc()]);
    mQualify.mockResolvedValue([]); // AE emitted no lead for anyone — this candidate was never scored
    const coord = fakeCoord();
    const res = await reEngagePhase(makeRunContext(), coord as never);
    expect(res.skipped).toBe(1); // deferred → counted as skipped, not closed
    expect(res.closed).toBe(0);
    expect(mDefer).toHaveBeenCalledWith('c1', expect.any(String)); // re-parked forward on the timeout row
    expect(mClose).not.toHaveBeenCalled(); // NOT irreversibly closed
    expect(coord.transition).not.toHaveBeenCalled(); // no Held board move — the row stays parked
  });

  it('OMITTED by ID-mismatch: the AE pursues a DIFFERENT apolloContactId → this candidate is omitted → DEFERRED', async () => {
    mDue.mockResolvedValue([tc()]); // apc1
    mQualify.mockResolvedValue([pursueLead('apcZZZ', 80)]); // a lead for a different contact; apc1 got no verdict
    const res = await reEngagePhase(makeRunContext(), fakeCoord() as never);
    expect(res.reEngaged).toBe(0);
    expect(res.skipped).toBe(1); // deferred (was omitted), not closed
    expect(res.closed).toBe(0);
    expect(mDefer).toHaveBeenCalledWith('c1', expect.any(String));
    expect(mReset).not.toHaveBeenCalled();
    expect(mClose).not.toHaveBeenCalled();
  });

  it('CAP: re_engage_count at the ≤2 limit → forced close WITHOUT spending an AE re-qualify', async () => {
    mDue.mockResolvedValue([tc({ reEngageCount: 2 })]);
    mClose.mockResolvedValue(1);
    const res = await reEngagePhase(makeRunContext(), fakeCoord() as never);
    expect(res.closed).toBe(1);
    expect(mQualify).not.toHaveBeenCalled();
  });

  it('LATE WIN: lifecycle terminal (replied) → skipped + closed as resolved; NO dedupe, NO Held board move', async () => {
    mDue.mockResolvedValue([tc({ lifecycleStage: 'replied' })]);
    mClose.mockResolvedValue(1);
    const coord = fakeCoord();
    const res = await reEngagePhase(makeRunContext(), coord as never);
    expect(res.skipped).toBe(1);
    expect(mQualify).not.toHaveBeenCalled();
    expect(mDedupe).not.toHaveBeenCalled(); // a win is never re-suppressed
    expect(coord.transition).not.toHaveBeenCalled(); // the win path already boarded it
  });

  it('LATE WIN at the CAP: a replied contact at re_engage_count=2 is still a WIN (checked first) — not re-suppressed', async () => {
    mDue.mockResolvedValue([tc({ reEngageCount: 2, lifecycleStage: 'replied' })]);
    mClose.mockResolvedValue(1);
    const coord = fakeCoord();
    const res = await reEngagePhase(makeRunContext(), coord as never);
    expect(res.skipped).toBe(1); // win, NOT a cap-close
    expect(res.closed).toBe(0);
    expect(mDedupe).not.toHaveBeenCalled();
    expect(coord.transition).not.toHaveBeenCalled();
  });

  it('SUPPRESSION: still in the 30-day cooldown → held (skipped), no AE call, no close (re-surfaces next run)', async () => {
    mDue.mockResolvedValue([tc()]);
    mSupp.mockResolvedValue([{ dedupeKey: 'k', reason: 'contacted_within_30d', channel: 'email' }]);
    const res = await reEngagePhase(makeRunContext(), fakeCoord() as never);
    expect(res.skipped).toBe(1);
    expect(mQualify).not.toHaveBeenCalled();
    expect(mClose).not.toHaveBeenCalled();
  });

  it('a reset CAS-miss (a concurrent run already reset it) → not counted, no lead emitted', async () => {
    mDue.mockResolvedValue([tc()]);
    mQualify.mockResolvedValue([pursueLead()]);
    mReset.mockResolvedValue(0);
    const res = await reEngagePhase(makeRunContext(), fakeCoord() as never);
    expect(res.reEngaged).toBe(0);
    expect(res.pursued).toEqual([]);
  });

  it('a below-threshold "pursue" is NOT re-engaged (the code owns the gate) → closed', async () => {
    mDue.mockResolvedValue([tc()]);
    mQualify.mockResolvedValue([pursueLead('apc1', 10)]); // pursue but score 10 < minScoreToPursue
    mClose.mockResolvedValue(1);
    const res = await reEngagePhase(makeRunContext(), fakeCoord() as never);
    expect(res.reEngaged).toBe(0);
    expect(res.closed).toBe(1);
  });

  it('empty due-query → no-op (no AE call)', async () => {
    mDue.mockResolvedValue([]);
    const res = await reEngagePhase(makeRunContext(), fakeCoord() as never);
    expect(res).toMatchObject({ reEngaged: 0, closed: 0, skipped: 0 });
    expect(mQualify).not.toHaveBeenCalled();
  });

  // The exhaustion learnings ledger: a no-response close writes ONE structured entry (hook/role/tier/
  // trigger), folded into the brief's single append later. A pursue or a late-win writes nothing.
  describe('exhaustion ledger', () => {
    it('DISCARD (evaluated, no fresh trigger) → ONE timeout_close entry with the spent hooks/role/tier/stale-trigger', async () => {
      mDue.mockResolvedValue([tc()]);
      mQualify.mockResolvedValue([discardLead('apc1')]); // evaluated → discard (the genuine no-fresh-trigger close)
      mClose.mockResolvedValue(1);
      const ctx = makeRunContext();
      await reEngagePhase(ctx, fakeCoord() as never);
      expect(ctx.exhaustionLedger).toEqual([
        { branch: 'timeout_close', outcome: 'no_fresh_trigger', account: 'Northwind Labs', accountTier: 'A', contactRole: 'VP', angle: ['old-hook'], triggerType: 'old funding round' },
      ]);
    });

    it('OMITTED (deferred, not closed) → NO ledger entry (nothing was decided)', async () => {
      mDue.mockResolvedValue([tc()]);
      mQualify.mockResolvedValue([]); // omitted → deferred
      const ctx = makeRunContext();
      await reEngagePhase(ctx, fakeCoord() as never);
      expect(ctx.exhaustionLedger).toEqual([]);
    });

    it('CAP close → ONE close entry (outcome no_response_cap_reached)', async () => {
      mDue.mockResolvedValue([tc({ reEngageCount: 2 })]);
      mClose.mockResolvedValue(1);
      const ctx = makeRunContext();
      await reEngagePhase(ctx, fakeCoord() as never);
      expect(ctx.exhaustionLedger).toEqual([{ branch: 'close', outcome: 'no_response_cap_reached', account: 'Northwind Labs', accountTier: 'A', contactRole: 'VP', angle: ['old-hook'], triggerType: 'old funding round' }]);
    });

    it('a CLOSE that LOST the CAS (close returned 0) writes NO ledger entry', async () => {
      mDue.mockResolvedValue([tc({ reEngageCount: 2 })]);
      mClose.mockResolvedValue(0); // a concurrent reset won
      const ctx = makeRunContext();
      await reEngagePhase(ctx, fakeCoord() as never);
      expect(ctx.exhaustionLedger).toEqual([]);
    });

    it('a LATE WIN writes NO ledger entry (a win is not a no-response failure)', async () => {
      mDue.mockResolvedValue([tc({ lifecycleStage: 'replied' })]);
      mClose.mockResolvedValue(1);
      const ctx = makeRunContext();
      await reEngagePhase(ctx, fakeCoord() as never);
      expect(ctx.exhaustionLedger).toEqual([]);
    });

    it('a PURSUE writes NO ledger entry', async () => {
      mDue.mockResolvedValue([tc()]);
      mQualify.mockResolvedValue([pursueLead()]);
      mReset.mockResolvedValue(1);
      const ctx = makeRunContext();
      await reEngagePhase(ctx, fakeCoord() as never);
      expect(ctx.exhaustionLedger).toEqual([]);
    });
  });

  // The crash-stranding self-heal. reEngageReset flips a row to active/touch_number=0 BEFORE the
  // fresh Touch-1 is materialized downstream; a mid-flight death strands it in a state no sweep owns. The phase
  // re-parks such rows to timeout (re_engage_at=now) at the TOP of the run so they re-qualify the same pass.
  describe('stranded re-engage reset self-heal', () => {
    it('re-parks a stranded reset (from a prior crash) BEFORE the due-query, preserving re_engage_count', async () => {
      mStranded.mockResolvedValue([{ contactId: 'strand1', reEngageCount: 1 }]);
      mRepark.mockResolvedValue(1);
      mDue.mockResolvedValue([]); // (its re-park makes it due, but the due-query is mocked; assert the re-park call)
      const ctx = makeRunContext();
      await reEngagePhase(ctx, fakeCoord() as never);
      // re-parked to now with the SAME re_engage_count (the original increment already happened in reEngageReset)
      expect(mRepark).toHaveBeenCalledWith('strand1', ctx.nowIso, 1);
      expect(ctx.runLog.some((g) => g.message.includes('stranded re-engage reset re-parked'))).toBe(true);
    });

    it('the stranded scan runs before the due-query — the re-parked row is re-qualified this SAME run', async () => {
      mStranded.mockResolvedValue([{ contactId: 'c1', reEngageCount: 0 }]);
      mRepark.mockResolvedValue(1);
      // After re-park, getTimeoutCampaignsDue surfaces it as due; it pursues on a fresh trigger and re-enters.
      mDue.mockResolvedValue([tc()]);
      mQualify.mockResolvedValue([pursueLead()]);
      mReset.mockResolvedValue(1);
      const res = await reEngagePhase(makeRunContext(), fakeCoord() as never);
      expect(mRepark).toHaveBeenCalledWith('c1', expect.any(String), 0);
      expect(res.reEngaged).toBe(1); // it healed AND re-qualified in the same pass
    });

    it('a re-park CAS-miss (a concurrent run/live touch raced past) is silent — no crash, no false heal log', async () => {
      mStranded.mockResolvedValue([{ contactId: 'strand1', reEngageCount: 1 }]);
      mRepark.mockResolvedValue(0); // lost the CAS
      mDue.mockResolvedValue([]);
      const ctx = makeRunContext();
      await reEngagePhase(ctx, fakeCoord() as never);
      expect(ctx.runLog.some((g) => g.message.includes('re-parked'))).toBe(false);
    });

    it('a stranded-scan failure degrades to a gap and the phase still runs the due-query', async () => {
      mStranded.mockRejectedValueOnce(new Error('db blip'));
      mDue.mockResolvedValue([]);
      const ctx = makeRunContext();
      const res = await reEngagePhase(ctx, fakeCoord() as never);
      expect(ctx.runLog.some((g) => g.message.includes('stranded-reset scan failed'))).toBe(true);
      expect(res).toMatchObject({ reEngaged: 0, closed: 0, skipped: 0 });
    });

    it('no stranded rows → no re-park call (the common case)', async () => {
      mStranded.mockResolvedValue([]);
      mDue.mockResolvedValue([]);
      await reEngagePhase(makeRunContext(), fakeCoord() as never);
      expect(mRepark).not.toHaveBeenCalled();
    });
  });
});
