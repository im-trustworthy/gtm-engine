import { describe, it, expect } from 'vitest';
import { reconcileBrief } from './pipeline';
import { makeRunContext } from '../testkit/fixtures';
import type { IntakeResult } from '../pipeline/types';

// The weekend --reconcile-only run returns this in place of the Morning Brief. Pin the contract that
// run.ts (prints .markdown) and closeRunState (reads the zeroed counts) depend on — the short-circuit itself
// is glue over intake (no full-pipeline harness exists), so this locks the one piece of new pure logic.
const intake = (over: Partial<IntakeResult> = {}): IntakeResult => ({
  learnings: null, apolloPlaybook: null, salesRoundupTranscripts: null, hookPerformance: [], conversionByTier: [],
  emailBudgetRemaining: 10, signalReport: null, intakeTickets: [],
  sendsDetected: 0, repliesDetected: 0, sendsReconciled: 0, recentMemory: [], recentDraftEdits: [], gaps: [],
  ...over,
});

describe('reconcileBrief — weekend reconcile-only summary', () => {
  it('reports the reconciled counts and zeroes every sourcing/staging/credit field', () => {
    const mb = reconcileBrief(makeRunContext(), intake({ sendsReconciled: 2, repliesDetected: 1 }), 3, 2);
    expect(mb.runSummary.emailDraftsStaged).toBe(0);
    expect(mb.runSummary.linkedinStaged).toBe(0);
    expect(mb.runSummary.xStaged).toBe(0);
    expect(mb.runSummary.creditsSpent).toBe(0); // a reconcile run spends no Apollo credits
    expect(mb.topOpportunities).toEqual([]);
    expect(mb.queuedByChannel).toEqual([]);
    expect(mb.needsSignOff.emailSendsToApprove).toEqual([]);
    expect(mb.needsSignOff.followupsAwaitingSend).toBe(3); // the awaiting-send count is carried through
    expect(mb.needsSignOff.sequencesAwaitingDisposition).toBe(2); // the disposition count too
    // the markdown run.ts prints: the reconciled counts + the "resume Monday" framing, NOT a Morning Brief
    expect(mb.markdown).toContain('Sends reconciled: **2**');
    expect(mb.markdown).toContain('Replies detected: **1**');
    expect(mb.markdown).toContain('Awaiting your send: **3**');
    expect(mb.markdown).toContain('Awaiting disposition: **2**');
    expect(mb.markdown).toContain('Weekend Reconcile');
    expect(mb.markdown).not.toContain('Morning Brief');
  });
});
