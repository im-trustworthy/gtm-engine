// Morning Brief rendering tests. Among them: (1) the spend line must report ALL metered Apollo credits (the
// accountant total that run_state records), not just the enrich phase; (2) phase labels must reflect the
// actual phase, not a hardcoded "Phase A" / "dry-run".

import { describe, it, expect } from 'vitest';
import { assembleMorningBrief, type BriefInput } from './brief';
import { makeRunContext, makeQualifiedLead } from '../testkit/fixtures';
import type { StageResult } from '../pipeline/types';

function makeStage(): StageResult {
  return {
    emailDrafts: [{ apolloContactId: 'apc_1', subject: 'Re: CRM cleanup', variantId: 'v1', staged: false, wouldStage: true }],
    sendQueue: [{ apolloContactId: 'apc_2', channel: 'linkedin', hookId: 'new-leader', body: 'hi' }],
    apolloUpserts: 0,
    supabaseUpserts: 0,
    sheetRefreshed: false,
    dashboard: { qualifiedByTier: { A: 1, B: 0, C: 0, D: 0 }, byChannel: { email: 0, linkedin: 1, x: 0 }, notes: [] },
    strategyRecs: [],
    gaps: [],
  };
}

function makeInput(over: Partial<BriefInput> = {}): BriefInput {
  return {
    ctx: makeRunContext(),
    leads: [makeQualifiedLead()],
    stage: makeStage(),
    // creditsSpentTotal deliberately non-zero to prove the brief NO LONGER reads it for the spend line.
    enrich: { enriched: [], queuedForApproval: [], creditsSpentTotal: 99 },
    analystNote: '',
    strategyRecs: [],
    keyInsights: [],
    heldByPm: [],
    heldAtQa: [],
    gaps: [],
    ...over,
  };
}

describe('assembleMorningBrief — spend line', () => {
  it('reports the credit-accountant total, not the enrich-phase subtotal', () => {
    // Fresh accountant → spentThisRun = 0, even though enrich.creditsSpentTotal = 99.
    const mb = assembleMorningBrief(makeInput());
    expect(mb.runSummary.creditsSpent).toBe(0);
    expect(mb.markdown).toContain('Apollo credits spent: **0**');
    expect(mb.markdown).not.toContain('**99**');
  });
});

describe('assembleMorningBrief — phase-aware labels', () => {
  it('Phase A reads as a dry-run that stages nothing', () => {
    const mb = assembleMorningBrief(makeInput({ ctx: makeRunContext({ phaseFlag: 'A' }) }));
    expect(mb.markdown).toContain('(Phase A — dry-run)');
    expect(mb.markdown).toContain('(Phase A stages none)');
    expect(mb.markdown).toContain('would-stage only');
  });

  it('Phase B carries no stale "Phase A" / "dry-run" strings', () => {
    const mb = assembleMorningBrief(makeInput({ ctx: makeRunContext({ phaseFlag: 'B' }) }));
    expect(mb.markdown).toContain('(Phase B — drafts staged on your approval)');
    expect(mb.markdown).toContain('staged as Gmail draft when you approve');
    expect(mb.markdown).not.toContain('Phase A');
    expect(mb.markdown).not.toContain('dry-run');
  });
});

describe('assembleMorningBrief — awaiting-send line', () => {
  it('renders "N follow-up(s) awaiting your send" when live sequences have stalled', () => {
    const mb = assembleMorningBrief(makeInput({ awaitingSendCount: 3 }));
    expect(mb.needsSignOff.followupsAwaitingSend).toBe(3);
    expect(mb.markdown).toContain('3 follow-up(s) awaiting your send');
    expect(mb.markdown).toContain('awaiting-send');
  });

  it('omits the line entirely when nothing is stalled (count 0 / unset → defaults to 0)', () => {
    const mb = assembleMorningBrief(makeInput());
    expect(mb.needsSignOff.followupsAwaitingSend).toBe(0);
    expect(mb.markdown).not.toContain('awaiting your send');
  });
});

describe('assembleMorningBrief — awaiting-disposition line', () => {
  it('renders "N sequence(s) exhausted — awaiting your disposition" when exhausted sequences were surfaced', () => {
    const mb = assembleMorningBrief(makeInput({ needsDispositionCount: 2 }));
    expect(mb.needsSignOff.sequencesAwaitingDisposition).toBe(2);
    expect(mb.markdown).toContain('2 sequence(s) exhausted — awaiting your disposition');
    expect(mb.markdown).toContain('needs-disposition');
  });

  it('omits the line entirely when nothing is awaiting disposition (count 0 / unset → defaults to 0)', () => {
    const mb = assembleMorningBrief(makeInput());
    expect(mb.needsSignOff.sequencesAwaitingDisposition).toBe(0);
    expect(mb.markdown).not.toContain('awaiting your disposition');
  });
});

describe('assembleMorningBrief — awaiting-email-reveal line', () => {
  it('renders the STOCK of un-emailable A-tier leads with the Phase-C unlock hint (Phase B)', () => {
    const mb = assembleMorningBrief(makeInput({ ctx: makeRunContext({ phaseFlag: 'B' }), awaitingEmailRevealCount: 58 }));
    expect(mb.needsSignOff.awaitingEmailReveal).toBe(58);
    expect(mb.markdown).toContain('58 A-tier lead(s) awaiting an email reveal');
    expect(mb.markdown).toContain('on-demand reveal unlocks at Phase C');
  });

  it('Phase C phrasing says approval reveals on-demand (no stale "unlocks at" hint)', () => {
    const mb = assembleMorningBrief(makeInput({ ctx: makeRunContext({ phaseFlag: 'C' }), awaitingEmailRevealCount: 4 }));
    expect(mb.markdown).toContain('approving the lead reveals on-demand');
    expect(mb.markdown).not.toContain('unlocks at Phase C');
  });

  it('omits the line entirely when the backlog is empty (0 / unset → defaults to 0)', () => {
    const mb = assembleMorningBrief(makeInput());
    expect(mb.needsSignOff.awaitingEmailReveal).toBe(0);
    expect(mb.markdown).not.toContain('awaiting an email reveal');
  });
});

describe('assembleMorningBrief — enrichment-to-approve label (eager reveal, GTM_EAGER_REVEAL)', () => {
  it('legacy mode (flag off, or off-Phase-C): "Enrichment to approve … A-tier email(s)" — accurate, the legacy gate only ever queues A-tier email-channel leads', () => {
    const mb = assembleMorningBrief(
      makeInput({
        ctx: makeRunContext({ phaseFlag: 'C', config: { ...makeRunContext().config, eagerReveal: false } }),
        enrich: { enriched: [], queuedForApproval: [{ apolloContactId: 'apc_a', creditsRequested: 1 }], creditsSpentTotal: 0 },
      }),
    );
    expect(mb.markdown).toContain('- Enrichment to approve: 1 A-tier email(s) = 1 credit(s)');
    expect(mb.markdown).not.toContain('Email reveals queued');
  });

  it('eager mode (Phase C + flag on): "Email reveals queued" — the eager need-set is any tier/channel, so the A-tier-email label would misdescribe the backlog', () => {
    const mb = assembleMorningBrief(
      makeInput({
        ctx: makeRunContext({ phaseFlag: 'C', config: { ...makeRunContext().config, eagerReveal: true } }),
        enrich: { enriched: [], queuedForApproval: [{ apolloContactId: 'apc_b', creditsRequested: 1 }, { apolloContactId: 'apc_c', creditsRequested: 1 }], creditsSpentTotal: 0 },
      }),
    );
    expect(mb.markdown).toContain('- Email reveals queued (no match / over budget / capped): 2 = 2 credit(s)');
    expect(mb.markdown).not.toContain('A-tier email(s)');
  });
});

describe('assembleMorningBrief — GTM_PM_REVIEW_QUEUE line', () => {
  it('renders "PM Review queue: N card(s), M with an unanswered operator comment" when N>0', () => {
    const mb = assembleMorningBrief(makeInput({ pmReviewQueueCount: 5, pmReviewQueueUnanswered: 2 }));
    expect(mb.needsSignOff.pmReviewQueueCount).toBe(5);
    expect(mb.needsSignOff.pmReviewQueueUnanswered).toBe(2);
    expect(mb.markdown).toContain('PM Review queue: 5 card(s)');
    expect(mb.markdown).toContain('2 with an unanswered operator comment');
  });

  it('omits the line entirely when the queue is empty (count 0 / unset → defaults to 0)', () => {
    const mb = assembleMorningBrief(makeInput());
    expect(mb.needsSignOff.pmReviewQueueCount).toBe(0);
    expect(mb.needsSignOff.pmReviewQueueUnanswered).toBe(0);
    expect(mb.markdown).not.toContain('PM Review queue');
  });
});

describe('assembleMorningBrief — rescued-by-revision line', () => {
  it('renders "QA rescued N draft(s) via revision" in the run summary when N>0', () => {
    const mb = assembleMorningBrief(makeInput({ rescuedByRevision: 2 }));
    expect(mb.runSummary.qaRescuedByRevision).toBe(2);
    expect(mb.markdown).toContain('QA rescued **2** draft(s) via revision');
  });

  it('omits the line when nothing was rescued (0 / unset → defaults to 0)', () => {
    const mb = assembleMorningBrief(makeInput());
    expect(mb.runSummary.qaRescuedByRevision).toBe(0);
    expect(mb.markdown).not.toContain('via revision');
  });
});

describe('assembleMorningBrief — strategy-rec [R-id] rendering + the adopt affordance', () => {
  it('renders each pending rec as "- Strategy [id]: recommendation _(supportingData)_"', () => {
    const mb = assembleMorningBrief(
      makeInput({ strategyRecs: [{ id: 'R-ab12cd', recommendation: 'Scale dirty-crm hooks', supportingData: 'dirty-crm converts well' }] }),
    );
    expect(mb.markdown).toContain('- Strategy [R-ab12cd]: Scale dirty-crm hooks _(dirty-crm converts well)_');
  });

  it('renders the adopt affordance line when at least one strategy rec is pending', () => {
    const mb = assembleMorningBrief(makeInput({ strategyRecs: [{ id: 'R-ab12cd', recommendation: 'x', supportingData: 'y' }] }));
    // the affordance also carries the experiment grammar (adopt/unadopt X-…).
    expect(mb.markdown).toContain('To adopt: comment `adopt R-xxxxxx` on this ticket and add the `request` label (an `adopt X-…` runs that experiment; `unadopt X-…` concludes it).');
  });

  it('renders every id when there are multiple pending recs', () => {
    const mb = assembleMorningBrief(
      makeInput({
        strategyRecs: [
          { id: 'R-111111', recommendation: 'first rec', supportingData: 'a' },
          { id: 'R-222222', recommendation: 'second rec', supportingData: 'b' },
        ],
      }),
    );
    expect(mb.markdown).toContain('[R-111111]');
    expect(mb.markdown).toContain('[R-222222]');
  });

  it('omits BOTH the rec lines and the adopt affordance when there are no pending recs', () => {
    const mb = assembleMorningBrief(makeInput({ strategyRecs: [] }));
    expect(mb.markdown).toContain('- Strategy changes: none');
    expect(mb.markdown).not.toContain('To adopt:');
    expect(mb.markdown).not.toContain('- Strategy [');
  });
});
