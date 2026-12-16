// Enrich step tests. Pins two things: (1) the legacy A-tier/email-channel/needed gate that fires
// whenever eager mode ISN'T active (flag off, or any phase but C); and
// (2) EAGER REVEAL (GTM_EAGER_REVEAL) — Phase C + the flag widens the need-set
// to any tier/channel, batch-excludes contacts with a work_email already on file, skips (never
// queues) contacts Apollo has no address for at all, and persists a matched reveal onto the contact
// row so a nightly-enriched contact never re-spends a credit at approval time. Every existing
// reserve/confirm/release + over-budget/deny→queue semantic is exercised unchanged in both modes.
// (3) the on-file read FAILS CLOSED: a getContactIdsWithWorkEmail error must queue every candidate
// and spend nothing, never fall through to the real reveal loop (which would re-spend on addresses
// the CRM may already hold).
// (4) the on-file exclusion is NOT eager-only — it runs on the legacy path too,
// so an A-tier contact already holding a work_email is excluded from `need` regardless of mode (the
// AE's enrichmentNeed guess is advisory, not a fact — see stage.ts's deriveEmailEnrichmentStatus
// docblock). An empty candidate set skips the read entirely (nothing to check).

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../integrations/apollo', () => ({ enrichEmail: vi.fn() }));
vi.mock('../integrations/supabase', () => ({
  getContactIdsWithWorkEmail: vi.fn(),
  setContactRevealedIdentity: vi.fn(),
  // CreditAccountant (real, not mocked) imports these.
  getMonthlyCreditsSpent: vi.fn().mockResolvedValue(0),
  recordCreditSpend: vi.fn().mockResolvedValue(undefined),
}));

import { enrich } from './enrich';
import { enrichEmail } from '../integrations/apollo';
import { getContactIdsWithWorkEmail, setContactRevealedIdentity, getMonthlyCreditsSpent } from '../integrations/supabase';
import { CreditAccountant } from '../agents/credit-accountant';
import { makeRunContext, makeQualifiedLead, makeCandidateContact } from '../testkit/fixtures';
import type { QualifiedLead } from './types';

const mockEnrichEmail = enrichEmail as unknown as ReturnType<typeof vi.fn>;
const mockOnFile = getContactIdsWithWorkEmail as unknown as ReturnType<typeof vi.fn>;
const mockSetRevealed = setContactRevealedIdentity as unknown as ReturnType<typeof vi.fn>;
const mockMonthly = getMonthlyCreditsSpent as unknown as ReturnType<typeof vi.fn>;

const matchResult = (email: string, fullName: string | null = 'Real Name') => ({ email, fullName, creditsSpent: 1 });
const noMatchResult = () => ({ email: null, fullName: null, creditsSpent: 0 });

beforeEach(() => {
  mockEnrichEmail.mockReset();
  mockOnFile.mockReset().mockResolvedValue(new Map());
  mockSetRevealed.mockReset().mockResolvedValue(undefined);
  mockMonthly.mockReset().mockResolvedValue(0);
});

/** A lead builder that always carries a contactUuid (openTickets runs before enrich and stamps it on
 *  every successfully-mirrored lead) unless a test deliberately omits it. */
const lead = (o: Partial<QualifiedLead> & { apolloContactId?: string; hasEmail?: boolean } = {}): QualifiedLead => {
  const { apolloContactId, hasEmail, ...rest } = o;
  return makeQualifiedLead({
    contactUuid: 'uuid-1',
    contact: makeCandidateContact({ apolloContactId: apolloContactId ?? 'apc_1', hasEmail: hasEmail ?? true }),
    ...rest,
  });
};

describe('enrich() — legacy path (eager mode NOT active: flag off, or any phase but C)', () => {
  it('flag off + Phase C: filters to tier A / enrichmentNeed=needed only, budget from nightlyEnrichmentBudgetCredits — the on-file exclusion runs on this path too, not just eager', async () => {
    const ctx = makeRunContext({
      phaseFlag: 'C',
      config: { ...makeRunContext().config, eagerReveal: false, nightlyEnrichmentBudgetCredits: 0 },
    });
    const aTierNeeded = lead({ apolloContactId: 'apc_a', tier: 'A', enrichmentNeed: 'needed' });
    const bTierLinkedin = lead({ apolloContactId: 'apc_b', tier: 'B', assignedChannel: 'linkedin', enrichmentNeed: 'needed' });
    const aTierNotNeeded = lead({ apolloContactId: 'apc_c', tier: 'A', enrichmentNeed: 'not_needed' });

    const r = await enrich(ctx, [aTierNeeded, bTierLinkedin, aTierNotNeeded]);

    expect(r.enriched).toEqual([]);
    expect(r.creditsSpentTotal).toBe(0);
    expect(r.queuedForApproval.map((q) => q.apolloContactId)).toEqual(['apc_a']); // only the A-tier/needed lead
    expect(mockOnFile).toHaveBeenCalledWith(['apc_a']); // batch-checked against the ONLY legacy candidate
    expect(mockEnrichEmail).not.toHaveBeenCalled();
  });

  it('flag off + Phase C, budget>0: a legacy candidate already holding a work_email is excluded from need — never re-revealed, never re-spent, never re-posted', async () => {
    mockOnFile.mockResolvedValue(new Map([['apc_onfile', 'Already Revealed']]));
    const ctx = makeRunContext({
      phaseFlag: 'C',
      config: { ...makeRunContext().config, eagerReveal: false, nightlyEnrichmentBudgetCredits: 10 },
      creditAccountant: new CreditAccountant(null, 200, 2500),
    });
    const onFile = lead({ apolloContactId: 'apc_onfile', tier: 'A', enrichmentNeed: 'needed' });
    const fresh = lead({ apolloContactId: 'apc_fresh', tier: 'A', enrichmentNeed: 'needed' });
    mockEnrichEmail.mockResolvedValueOnce(matchResult('fresh@example.com'));
    const r = await enrich(ctx, [onFile, fresh]);
    expect(r.enriched.map((e) => e.apolloContactId)).toEqual(['apc_fresh']);
    expect(mockEnrichEmail).toHaveBeenCalledTimes(1);
    expect(mockEnrichEmail).toHaveBeenCalledWith('apc_fresh');
  });

  it('empty candidate set skips the on-file batch read entirely (nothing to check, no pointless round trip)', async () => {
    const ctx = makeRunContext({
      phaseFlag: 'C',
      config: { ...makeRunContext().config, eagerReveal: false, nightlyEnrichmentBudgetCredits: 10 },
    });
    const bTierLinkedin = lead({ apolloContactId: 'apc_b', tier: 'B', assignedChannel: 'linkedin', enrichmentNeed: 'needed' });
    const r = await enrich(ctx, [bTierLinkedin]);
    expect(r.queuedForApproval).toEqual([]);
    expect(mockOnFile).not.toHaveBeenCalled();
  });

  it('Phase A with the flag ON stays inert: eager mode requires Phase C, so it falls to the legacy A-tier gate (Phase A invariant — zero spend by construction)', async () => {
    const ctx = makeRunContext({
      phaseFlag: 'A',
      config: { ...makeRunContext().config, eagerReveal: true, eagerRevealRunBudget: 60, nightlyEnrichmentBudgetCredits: 0 },
    });
    const bTier = lead({ apolloContactId: 'apc_b', tier: 'B', assignedChannel: 'linkedin' });
    const r = await enrich(ctx, [bTier]);
    expect(r.enriched).toEqual([]);
    expect(r.queuedForApproval).toEqual([]); // not A-tier/needed → not even queued under the legacy gate
    expect(r.creditsSpentTotal).toBe(0);
    expect(mockOnFile).not.toHaveBeenCalled();
    expect(mockEnrichEmail).not.toHaveBeenCalled();
  });

  it('Phase B with the flag ON stays reveal-free: same legacy gate, no eager widening', async () => {
    const ctx = makeRunContext({
      phaseFlag: 'B',
      config: { ...makeRunContext().config, eagerReveal: true, eagerRevealRunBudget: 60, nightlyEnrichmentBudgetCredits: 5 },
    });
    const bTier = lead({ apolloContactId: 'apc_b', tier: 'B', assignedChannel: 'x' });
    const r = await enrich(ctx, [bTier]);
    expect(r.enriched).toEqual([]);
    expect(r.queuedForApproval).toEqual([]); // B-tier is never in the legacy need-set
    expect(mockOnFile).not.toHaveBeenCalled();
    expect(mockEnrichEmail).not.toHaveBeenCalled();
  });

  it('legacy budget>0 path still enriches an A-tier/needed lead exactly as before (byte-identical reserve/confirm)', async () => {
    const ctx = makeRunContext({
      phaseFlag: 'C',
      config: { ...makeRunContext().config, eagerReveal: false, nightlyEnrichmentBudgetCredits: 10 },
      creditAccountant: new CreditAccountant(null, 200, 2500),
    });
    mockEnrichEmail.mockResolvedValueOnce(matchResult('found@example.com'));
    const aTierNeeded = lead({ apolloContactId: 'apc_a', tier: 'A', enrichmentNeed: 'needed' });
    const r = await enrich(ctx, [aTierNeeded]);
    expect(r.enriched).toEqual([{ apolloContactId: 'apc_a', email: 'found@example.com', fullName: 'Real Name', creditsSpent: 1 }]);
    expect(r.creditsSpentTotal).toBe(1);
    expect(r.queuedForApproval).toEqual([]);
  });
});

describe('enrich() — eager mode (Phase C + GTM_EAGER_REVEAL on)', () => {
  const eagerCtx = (over: Partial<ReturnType<typeof makeRunContext>['config']> = {}) =>
    makeRunContext({
      phaseFlag: 'C',
      config: { ...makeRunContext().config, eagerReveal: true, eagerRevealRunBudget: 60, ...over },
      creditAccountant: new CreditAccountant(null, 200, 2500),
    });

  it('widens the need-set to ANY tier / ANY channel (not just A-tier email)', async () => {
    const ctx = eagerCtx();
    mockEnrichEmail
      .mockResolvedValueOnce(matchResult('a@example.com'))
      .mockResolvedValueOnce(matchResult('b@example.com'))
      .mockResolvedValueOnce(matchResult('c@example.com'));
    const leads = [
      lead({ apolloContactId: 'apc_a', tier: 'A', assignedChannel: 'email' }),
      lead({ apolloContactId: 'apc_b', tier: 'B', assignedChannel: 'linkedin' }),
      lead({ apolloContactId: 'apc_c', tier: 'D', assignedChannel: 'x' }),
    ];
    const r = await enrich(ctx, leads);
    expect(r.enriched.map((e) => e.apolloContactId).sort()).toEqual(['apc_a', 'apc_b', 'apc_c']);
    expect(r.creditsSpentTotal).toBe(3);
  });

  it('excludes a contact whose work_email is already on file (batch-checked, never re-spent)', async () => {
    mockOnFile.mockResolvedValue(new Map([['apc_onfile', 'Already Revealed']]));
    const ctx = eagerCtx();
    const onFile = lead({ apolloContactId: 'apc_onfile' });
    const needsReveal = lead({ apolloContactId: 'apc_fresh' });
    mockEnrichEmail.mockResolvedValueOnce(matchResult('fresh@example.com'));
    const r = await enrich(ctx, [onFile, needsReveal]);
    expect(r.enriched.map((e) => e.apolloContactId)).toEqual(['apc_fresh']);
    expect(r.queuedForApproval).toEqual([]);
    expect(mockEnrichEmail).toHaveBeenCalledTimes(1);
    expect(mockEnrichEmail).toHaveBeenCalledWith('apc_fresh');
    // getContactIdsWithWorkEmail is batch-checked only against the still-plausible candidates.
    expect(mockOnFile).toHaveBeenCalledWith(expect.arrayContaining(['apc_onfile', 'apc_fresh']));
  });

  it('hasEmail=false is skipped WITHOUT queueing (an approval can never conjure an address Apollo does not sell) and is counted in a runLog gap', async () => {
    const ctx = eagerCtx();
    const noAddress1 = lead({ apolloContactId: 'apc_none1', hasEmail: false });
    const noAddress2 = lead({ apolloContactId: 'apc_none2', hasEmail: false });
    const reveal = lead({ apolloContactId: 'apc_ok' });
    mockEnrichEmail.mockResolvedValueOnce(matchResult('ok@example.com'));
    const r = await enrich(ctx, [noAddress1, noAddress2, reveal]);
    expect(r.enriched.map((e) => e.apolloContactId)).toEqual(['apc_ok']);
    expect(r.queuedForApproval).toEqual([]); // never queued — not even as an approval ask
    expect(mockEnrichEmail).toHaveBeenCalledTimes(1);
    const gapMsg = ctx.runLog.find((g) => g.message.includes('hasEmail=false'));
    expect(gapMsg?.message).toContain('skipped 2 contact(s)');
  });

  it('local eager budget exhaustion queues the remainder (existing over-budget→queue semantics)', async () => {
    const ctx = eagerCtx({ eagerRevealRunBudget: 1 });
    mockEnrichEmail.mockResolvedValueOnce(matchResult('first@example.com'));
    const first = lead({ apolloContactId: 'apc_first' });
    const second = lead({ apolloContactId: 'apc_second' });
    const r = await enrich(ctx, [first, second]);
    expect(r.enriched.map((e) => e.apolloContactId)).toEqual(['apc_first']);
    expect(r.queuedForApproval).toEqual([{ apolloContactId: 'apc_second', creditsRequested: 1 }]);
    expect(mockEnrichEmail).toHaveBeenCalledTimes(1); // the queued one never even calls Apollo
  });

  it('a shared credit-accountant denial (monthly cap reached) queues, without touching the local eager budget', async () => {
    mockMonthly.mockResolvedValue(2500); // monthly cap already exhausted
    const ctx = eagerCtx({ eagerRevealRunBudget: 60 });
    const capped = lead({ apolloContactId: 'apc_capped' });
    const r = await enrich(ctx, [capped]);
    expect(r.enriched).toEqual([]);
    expect(r.queuedForApproval).toEqual([{ apolloContactId: 'apc_capped', creditsRequested: 1 }]);
    expect(mockEnrichEmail).not.toHaveBeenCalled(); // denied before the Apollo call
  });

  it('a no-match reveal releases the credit and queues (existing no-match→release semantics), unchanged in eager mode', async () => {
    mockEnrichEmail.mockResolvedValueOnce(noMatchResult());
    const ctx = eagerCtx();
    const l = lead({ apolloContactId: 'apc_nomatch' });
    const r = await enrich(ctx, [l]);
    expect(r.enriched).toEqual([]);
    expect(r.queuedForApproval).toEqual([{ apolloContactId: 'apc_nomatch', creditsRequested: 1 }]);
    expect(r.creditsSpentTotal).toBe(0);
    expect(mockSetRevealed).not.toHaveBeenCalled();
  });

  it('fails CLOSED (not open) when the work-email-on-file read errors: queues every candidate, spends nothing, never calls Apollo — a transient read failure must never re-spend on addresses already on file', async () => {
    mockOnFile.mockRejectedValueOnce(new Error('PostgREST unreachable'));
    const ctx = eagerCtx();
    const onFileMaybe = lead({ apolloContactId: 'apc_a' });
    const another = lead({ apolloContactId: 'apc_b' });
    const r = await enrich(ctx, [onFileMaybe, another]);
    expect(r.enriched).toEqual([]);
    expect(r.creditsSpentTotal).toBe(0);
    expect(r.queuedForApproval.map((q) => q.apolloContactId).sort()).toEqual(['apc_a', 'apc_b']);
    expect(mockEnrichEmail).not.toHaveBeenCalled(); // zero spend, zero Apollo calls — not an over-ask fallthrough
    expect(ctx.runLog.some((g) => g.message.includes('work-email-on-file read failed') && g.message.includes('queuing all 2 candidate'))).toBe(true);
  });

  it('a run budget of 0 still widens the need-set but spends nothing (queues every eager candidate)', async () => {
    const ctx = eagerCtx({ eagerRevealRunBudget: 0 });
    const l = lead({ apolloContactId: 'apc_zero', tier: 'D', assignedChannel: 'x' });
    const r = await enrich(ctx, [l]);
    expect(r.enriched).toEqual([]);
    expect(r.creditsSpentTotal).toBe(0);
    expect(r.queuedForApproval).toEqual([{ apolloContactId: 'apc_zero', creditsRequested: 1 }]);
    expect(mockEnrichEmail).not.toHaveBeenCalled();
  });
});

describe('enrich() — persistence of a matched reveal (applies to any budget>0 path, eager or legacy)', () => {
  it('persists the revealed email + un-masked name onto the contact row right after confirm()', async () => {
    const ctx = makeRunContext({
      phaseFlag: 'C',
      config: { ...makeRunContext().config, eagerReveal: true, eagerRevealRunBudget: 60 },
      creditAccountant: new CreditAccountant(null, 200, 2500),
    });
    mockEnrichEmail.mockResolvedValueOnce(matchResult('sam@example.com', 'Samira Real'));
    const l = lead({ apolloContactId: 'apc_1' });
    const r = await enrich(ctx, [l]);
    expect(r.enriched).toEqual([{ apolloContactId: 'apc_1', email: 'sam@example.com', fullName: 'Samira Real', creditsSpent: 1 }]);
    expect(mockSetRevealed).toHaveBeenCalledWith('uuid-1', { workEmail: 'sam@example.com', fullName: 'Samira Real' });
  });

  it('a persist failure logs a runLog gap but keeps the revealed email in the result (never lost)', async () => {
    mockSetRevealed.mockRejectedValueOnce(new Error('db down'));
    const ctx = makeRunContext({
      phaseFlag: 'C',
      config: { ...makeRunContext().config, eagerReveal: true, eagerRevealRunBudget: 60 },
      creditAccountant: new CreditAccountant(null, 200, 2500),
    });
    mockEnrichEmail.mockResolvedValueOnce(matchResult('sam@example.com'));
    const l = lead({ apolloContactId: 'apc_1' });
    const r = await enrich(ctx, [l]);
    expect(r.enriched).toEqual([{ apolloContactId: 'apc_1', email: 'sam@example.com', fullName: 'Real Name', creditsSpent: 1 }]);
    expect(ctx.runLog.some((g) => g.message.includes('work_email persist failed') && g.message.includes('db down'))).toBe(true);
  });

  it('no contactUuid (e.g. the open-tickets mirror failed) skips the persist call and logs why, keeping the reveal in-run', async () => {
    const ctx = makeRunContext({
      phaseFlag: 'C',
      config: { ...makeRunContext().config, eagerReveal: true, eagerRevealRunBudget: 60 },
      creditAccountant: new CreditAccountant(null, 200, 2500),
    });
    mockEnrichEmail.mockResolvedValueOnce(matchResult('sam@example.com'));
    const l = lead({ apolloContactId: 'apc_1', contactUuid: undefined });
    const r = await enrich(ctx, [l]);
    expect(r.enriched).toEqual([{ apolloContactId: 'apc_1', email: 'sam@example.com', fullName: 'Real Name', creditsSpent: 1 }]);
    expect(mockSetRevealed).not.toHaveBeenCalled();
    expect(ctx.runLog.some((g) => g.message.includes('no contactUuid to persist'))).toBe(true);
  });
});

describe('enrich() — bench seam (GTM_ACCOUNT_TICKETS × GTM_EAGER_REVEAL)', () => {
  it('legacy path excludes a benched lead on BOTH sides of the budget gate: never queued (budget 0) and never spent on (budget > 0)', async () => {
    const queuedCtx = makeRunContext({
      phaseFlag: 'C',
      config: { ...makeRunContext().config, eagerReveal: false, nightlyEnrichmentBudgetCredits: 0 },
    });
    const benched = lead({ apolloContactId: 'apc_bench', tier: 'A', enrichmentNeed: 'needed', benched: true });
    const primary = lead({ apolloContactId: 'apc_primary', tier: 'A', enrichmentNeed: 'needed' });

    const queued = await enrich(queuedCtx, [benched, primary]);
    expect(queued.queuedForApproval.map((q) => q.apolloContactId)).toEqual(['apc_primary']);

    const spendCtx = makeRunContext({
      phaseFlag: 'C',
      config: { ...makeRunContext().config, eagerReveal: false, nightlyEnrichmentBudgetCredits: 10 },
      creditAccountant: new CreditAccountant(null, 200, 2500),
    });
    mockEnrichEmail.mockResolvedValue(matchResult('primary@northwind.example'));
    const spent = await enrich(spendCtx, [benched, primary]);
    expect(mockEnrichEmail).toHaveBeenCalledTimes(1);
    expect(mockEnrichEmail).toHaveBeenCalledWith('apc_primary');
    expect(spent.enriched.map((e) => e.apolloContactId)).toEqual(['apc_primary']);
  });

  it('eager mode INCLUDES a benched lead: eager mode reveals every sourced contact, and the reveal persists to the bench contact row', async () => {
    const ctx = makeRunContext({
      phaseFlag: 'C',
      config: { ...makeRunContext().config, eagerReveal: true, eagerRevealRunBudget: 60 },
      creditAccountant: new CreditAccountant(null, 200, 2500),
    });
    mockEnrichEmail.mockResolvedValueOnce(matchResult('bench@northwind.example', 'Bench Person'));
    const benched = lead({ apolloContactId: 'apc_bench', tier: 'B', assignedChannel: 'linkedin', enrichmentNeed: 'not_needed', benched: true, contactUuid: 'uuid-bench' });

    const r = await enrich(ctx, [benched]);

    expect(mockEnrichEmail).toHaveBeenCalledWith('apc_bench');
    expect(r.enriched).toEqual([{ apolloContactId: 'apc_bench', email: 'bench@northwind.example', fullName: 'Bench Person', creditsSpent: 1 }]);
    expect(mockSetRevealed).toHaveBeenCalledWith('uuid-bench', { workEmail: 'bench@northwind.example', fullName: 'Bench Person' });
  });
});
