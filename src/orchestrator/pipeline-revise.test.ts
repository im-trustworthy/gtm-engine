// The nightly QA→Drafter revision loop (reviseOnce), driven through runLeadChain with draft/qa/redraft/
// review mocked. Pins:
//   1. Identity re-stamp parity — a redraft that MUTATES the draft identity is merged back onto the ORIGINAL
//      identity, so the re-QA judges the REVISED draft (not the original flawed one).
//   2. Safe pairing — a REORDERED or DROPPED-item redraft return can never cross-stamp
//      one draft's identity onto another's copy; unmatched requests degrade to re-flagging the original.
//   3. Round knob (GTM_QA_REVISE_ROUNDS) — unset ⇒ exactly one revision cycle; 2 ⇒ a twice-failing draft gets
//      exactly two redraft→re-QA rounds then holds; mixed rounds carry still-failing drafts forward with the
//      FRESH QA reason while the final hold keeps the ORIGINAL reason (classifyQaHold contract).
//   4. Abort semantics — a mid-round agent throw KEEPS earlier rounds' completed rescues; still-pending drafts
//      flag per how many FULL rounds completed (0 → plain original reason, the same as the safe() fallback).
//   5. Rescued-by-revision telemetry — ctx.qaRescuedCount counts drafts that failed first QA and passed after
//      a revision round, accumulating across leads sharing one run ctx.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../integrations/supabase', async (importActual) => {
  const actual = await importActual<typeof import('../integrations/supabase')>();
  return { ...actual, upsertDraft: vi.fn(), setContactStatus: vi.fn() };
});
vi.mock('../pipeline/draft', () => ({ draft: vi.fn(), redraft: vi.fn() }));
vi.mock('../pipeline/qa', () => ({ qa: vi.fn() }));
vi.mock('../pipeline/review', () => ({ reviewOne: vi.fn() }));
vi.mock('./ticket-lifecycle', () => ({ openTickets: vi.fn(), advanceDrafting: vi.fn(), advanceQa: vi.fn() }));

import { runLeadChain } from './pipeline';
import { upsertDraft, setContactStatus } from '../integrations/supabase';
import { draft, redraft } from '../pipeline/draft';
import { qa } from '../pipeline/qa';
import { reviewOne } from '../pipeline/review';
import { loadConfig } from '../config';
import { makeRunContext, makeQualifiedLead, emptyEnrichResult } from '../testkit/fixtures';
import type { Coordinator } from './coordinator';
import type { Draft, DraftPackage, QaFlag, QaResult, ReviewedLead, RunContext } from '../pipeline/types';

const upsertDraftMock = vi.mocked(upsertDraft);
const setContactStatusMock = vi.mocked(setContactStatus);
const draftMock = vi.mocked(draft);
const redraftMock = vi.mocked(redraft);
const qaMock = vi.mocked(qa);
const reviewOneMock = vi.mocked(reviewOne);

const CID = 'apc_1'; // makeCandidateContact default apolloContactId

const aDraft = (variantId: string, body: string): Draft => ({
  apolloContactId: CID,
  channel: 'email',
  hookId: 'new-leader',
  variantId,
  isFollowup: false,
  subject: 'Idea for you',
  body,
  proofClaimsUsed: [],
  prospectSources: [],
});

// A first-QA result that BOUNCES the flawed draft back to the Drafter (fixable craft issue).
const revise = (flawed: Draft): QaResult => ({ passed: [], flagged: [], revisionRequests: [{ draft: flawed, reason: 'unsourced stat — source or generalize' }], summary: 'revise' });
// A re-QA that PASSES whatever package it is handed (the revised draft survived).
const passWhatever = async (_ctx: RunContext, packages: DraftPackage[]): Promise<QaResult> => ({ passed: packages.flatMap((p) => p.drafts), flagged: [], revisionRequests: [], summary: 'ok' });
// A re-QA that still FAILS the revised draft (nothing passes, no new revisable flag → the loop just retries).
const stillFail = async (): Promise<QaResult> => ({ passed: [], flagged: [], revisionRequests: [], summary: 'still bad' });
// A redraft that revises whatever it is given (identities preserved), appending '+rev' per pass.
const redraftAppend = async (_ctx: RunContext, revs: QaFlag[]): Promise<Draft[]> => revs.map((r) => ({ ...r.draft, body: `${r.draft.body}+rev` }));

const stubCoord = () => ({ holdTicket: vi.fn().mockResolvedValue(undefined) }) as unknown as Coordinator;
// Pin the knob explicitly — makeRunContext inherits loadConfig() from the shell env, so a stray
// GTM_QA_REVISE_ROUNDS in the environment would silently flip a "knob unset" test's meaning.
const ctxWithRounds = (n: 1 | 2) => makeRunContext({ config: { ...loadConfig(), qaReviseRounds: n } });

beforeEach(() => {
  upsertDraftMock.mockReset().mockResolvedValue({ id: 'd1', gmailDraftId: null });
  setContactStatusMock.mockReset().mockResolvedValue(undefined);
  draftMock.mockReset();
  redraftMock.mockReset();
  qaMock.mockReset();
  reviewOneMock.mockReset().mockImplementation(async (_ctx, lead, drafts) => ({ lead, drafts, ticketId: lead.ticketId ?? null, approved: true, pmReason: 'approved', pmConcerns: [] }) as ReviewedLead);
});

describe('reviseOnce — identity re-stamp parity', () => {
  it('a redraft that MUTATES variantId is merged onto the ORIGINAL identity → the re-QA judges the REVISED body', async () => {
    const lead = makeQualifiedLead();
    const flawed = aDraft('v1', 'flawed body');
    const revisedMutated = aDraft('v2-MUTATED', 'revised body'); // the model dropped the original identity
    draftMock.mockResolvedValue([{ apolloContactId: CID, drafts: [flawed] }] as DraftPackage[]);
    qaMock.mockImplementationOnce(async () => revise(flawed)).mockImplementationOnce(passWhatever);
    redraftMock.mockResolvedValue([revisedMutated]);

    const ctx = ctxWithRounds(1);
    const outcome = await runLeadChain(ctx, lead, emptyEnrichResult(), stubCoord());

    // The re-QA (2nd qa call — reviseOnce calls qaPhase(ctx, reconstructed, leads), so packages is arg index 1)
    // saw the REVISED body, re-stamped back onto the ORIGINAL variantId 'v1'.
    const reQaPackages = qaMock.mock.calls[1]![1] as DraftPackage[];
    const reQaDraft = reQaPackages.flatMap((p) => p.drafts)[0]!;
    expect(reQaDraft.body).toBe('revised body');
    expect(reQaDraft.variantId).toBe('v1'); // WITHOUT the re-stamp this would be 'v2-MUTATED' and the re-QA would judge the original flawed draft
    // The re-QA also receives the LEADS context (parity with the first QA pass).
    expect(qaMock.mock.calls[1]![2]).toEqual([lead]);
    // The rescued draft that flows to PM carries the revised body under the original identity.
    expect(outcome.qaPassed).toHaveLength(1);
    expect(outcome.qaPassed[0]!.body).toBe('revised body');
    expect(outcome.qaPassed[0]!.variantId).toBe('v1');
    expect(ctx.qaRescuedCount).toBe(1);
  });
});

// redraft()'s return is model-emitted — count and order are NOT enforced in code.
// reviseOnce must pair revisions back to requests safely (pass-1 exact draftKey, pass-2 same-contact index
// fallback — pairRevisedByIdentity), never by blind index. runLeadChain drives ONE lead, so these integration
// cases use same-contact A/B variants; the multi-CONTACT reorder/drop cases are pinned at the unit level
// (src/pipeline/util.test.ts) since reviseOnce's only call site is per-lead.
describe('reviseOnce — safe pairing of the redraft return (reorder / dropped item)', () => {
  it('REORDERED return with identities preserved → each variant rescues with its OWN revised body (pass-1)', async () => {
    const lead = makeQualifiedLead();
    const v1 = aDraft('v1', 'v1 flawed');
    const v2 = aDraft('v2', 'v2 flawed');
    draftMock.mockResolvedValue([{ apolloContactId: CID, drafts: [v1, v2] }] as DraftPackage[]);
    qaMock
      .mockImplementationOnce(async () => ({ passed: [], flagged: [], revisionRequests: [{ draft: v1, reason: 'r1' }, { draft: v2, reason: 'r2' }], summary: 'revise' }))
      // re-QA passes ONLY v1 — under blind index pairing the reversed return below would have handed v1 the
      // v2 revision's copy, and that mis-stamped draft would be what "rescues".
      .mockImplementationOnce(async (_ctx: RunContext, packages: DraftPackage[]) => ({ passed: packages.flatMap((p) => p.drafts).filter((d) => d.variantId === 'v1'), flagged: [], revisionRequests: [], summary: 'ok' }));
    // the model returns the batch REVERSED, identities preserved
    redraftMock.mockResolvedValue([aDraft('v2', 'v2 revised'), aDraft('v1', 'v1 revised')]);

    const ctx = ctxWithRounds(1);
    const outcome = await runLeadChain(ctx, lead, emptyEnrichResult(), stubCoord());

    expect(outcome.qaPassed).toHaveLength(1);
    expect(outcome.qaPassed[0]!.variantId).toBe('v1');
    expect(outcome.qaPassed[0]!.body).toBe('v1 revised'); // NOT 'v2 revised' — the cross-pair that safe pairing prevents
    expect(ctx.qaRescuedCount).toBe(1);
  });

  it('DROPPED item: model returns only the v2 revision → v2 rescues; v1 re-flags its ORIGINAL copy (never v2\'s)', async () => {
    const lead = makeQualifiedLead();
    const v1 = aDraft('v1', 'v1 flawed');
    const v2 = aDraft('v2', 'v2 flawed');
    draftMock.mockResolvedValue([{ apolloContactId: CID, drafts: [v1, v2] }] as DraftPackage[]);
    qaMock
      .mockImplementationOnce(async () => ({ passed: [], flagged: [], revisionRequests: [{ draft: v1, reason: 'r1 original' }, { draft: v2, reason: 'r2' }], summary: 'revise' }))
      // re-QA passes only REVISED copy — the un-revised original flawed v1 must not pass
      .mockImplementationOnce(async (_ctx: RunContext, packages: DraftPackage[]) => ({ passed: packages.flatMap((p) => p.drafts).filter((d) => d.body.includes('revised')), flagged: [], revisionRequests: [], summary: 'ok' }));
    // ONE returned item, keyed exactly to v2, sitting at v1's index 0 — blind index pairing would stamp v1's
    // identity onto v2's copy and rescue v1 carrying the wrong body.
    redraftMock.mockResolvedValue([aDraft('v2', 'v2 revised')]);

    const ctx = ctxWithRounds(1);
    const outcome = await runLeadChain(ctx, lead, emptyEnrichResult(), stubCoord());

    expect(outcome.qaPassed.map((d) => d.variantId)).toEqual(['v2']);
    expect(outcome.qaPassed[0]!.body).toBe('v2 revised');
    // v1 degraded SAFELY: re-flagged with its ORIGINAL copy (the `?? current` fallback), counted as still-held
    expect(outcome.qaFlagged.some((d) => d.variantId === 'v1' && d.body === 'v1 flawed')).toBe(true);
    expect(ctx.runLog.some((g) => /1 of 2 revised draft\(s\) still failed QA/.test(g.message))).toBe(true);
    expect(ctx.qaRescuedCount).toBe(1);
  });
});

describe('reviseOnce — round knob GTM_QA_REVISE_ROUNDS', () => {
  const flawed = aDraft('v1', 'flawed body');
  const revised = aDraft('v1', 'revised body');

  it('knob unset (default 1) → exactly ONE revision cycle (one redraft, one re-QA), then holds', async () => {
    const lead = makeQualifiedLead();
    draftMock.mockResolvedValue([{ apolloContactId: CID, drafts: [flawed] }] as DraftPackage[]);
    qaMock.mockImplementationOnce(async () => revise(flawed)).mockImplementationOnce(stillFail);
    redraftMock.mockResolvedValue([revised]);

    const ctx = ctxWithRounds(1);
    const outcome = await runLeadChain(ctx, lead, emptyEnrichResult(), stubCoord());

    expect(redraftMock).toHaveBeenCalledTimes(1); // exactly one revision, no re-loop
    expect(qaMock).toHaveBeenCalledTimes(2); // qa → re-qa
    expect(outcome.qaPassed).toHaveLength(0);
    expect(outcome.holdReason).toMatch(/Still failing QA after one revision — unsourced stat/);
    expect(ctx.qaRescuedCount).toBe(0);
  });

  it('knob=2 → a TWICE-failing draft gets exactly TWO revision rounds then holds; board category derives from the ORIGINAL reason', async () => {
    const lead = makeQualifiedLead({ ticketId: 'GTM-9' });
    draftMock.mockResolvedValue([{ apolloContactId: CID, drafts: [flawed] }] as DraftPackage[]);
    qaMock
      // ORIGINAL reason is a stale-trigger — the final hold must classify on IT, through the prefix
      .mockImplementationOnce(async () => ({ passed: [], flagged: [], revisionRequests: [{ draft: flawed, reason: 'the event already concluded last month' }], summary: 'revise' }))
      .mockImplementationOnce(stillFail) // round-1 re-QA fails
      .mockImplementationOnce(stillFail); // round-2 re-QA fails
    redraftMock.mockResolvedValue([revised]);

    const ctx = ctxWithRounds(2);
    const holdTicket = vi.fn().mockResolvedValue(undefined);
    const outcome = await runLeadChain(ctx, lead, emptyEnrichResult(), { holdTicket } as unknown as Coordinator);

    expect(redraftMock).toHaveBeenCalledTimes(2); // two rounds
    expect(qaMock).toHaveBeenCalledTimes(3); // first + two re-QAs
    expect(outcome.qaPassed).toHaveLength(0);
    expect(outcome.holdReason).toMatch(/Still failing QA after 2 revisions — the event already concluded last month/);
    // classifyQaHold reads the ORIGINAL reason through the prefix → the board bucket stays 'stale-trigger'
    expect(holdTicket).toHaveBeenCalledWith('GTM-9', 'stale-trigger', expect.any(String), expect.any(String));
    expect(ctx.qaRescuedCount).toBe(0);
  });

  it('knob=2 → a draft failing round 1 but passing round 2 is rescued and counted exactly once', async () => {
    const lead = makeQualifiedLead();
    draftMock.mockResolvedValue([{ apolloContactId: CID, drafts: [flawed] }] as DraftPackage[]);
    qaMock
      .mockImplementationOnce(async () => revise(flawed)) // first QA → revise
      .mockImplementationOnce(stillFail) // round-1 re-QA fails
      .mockImplementationOnce(passWhatever); // round-2 re-QA passes
    redraftMock.mockResolvedValue([revised]);

    const ctx = ctxWithRounds(2);
    const outcome = await runLeadChain(ctx, lead, emptyEnrichResult(), stubCoord());

    expect(redraftMock).toHaveBeenCalledTimes(2); // two rounds, second one rescued it
    expect(outcome.qaPassed).toHaveLength(1);
    expect(outcome.qaPassed[0]!.body).toBe('revised body');
    expect(ctx.qaRescuedCount).toBe(1); // counted once despite two rounds
  });

  // The multi-round carry-forward machinery with >1 draft — pins that a
  // rescued draft leaves `pending`, that later rounds see EARLIER rounds' revisions (latestByKey), and that
  // the final merge holds no duplicates.
  it('knob=2 MIXED rounds: v1 rescues in round 1, v2 in round 2 — carry-forward machinery', async () => {
    const lead = makeQualifiedLead();
    const v1 = aDraft('v1', 'v1 flawed');
    const v2 = aDraft('v2', 'v2 flawed');
    draftMock.mockResolvedValue([{ apolloContactId: CID, drafts: [v1, v2] }] as DraftPackage[]);
    qaMock
      .mockImplementationOnce(async () => ({ passed: [], flagged: [], revisionRequests: [{ draft: v1, reason: 'r1' }, { draft: v2, reason: 'r2' }], summary: 'revise' }))
      // round-1 re-QA passes ONLY v1
      .mockImplementationOnce(async (_c: RunContext, pkgs: DraftPackage[]) => ({ passed: pkgs.flatMap((p) => p.drafts).filter((d) => d.variantId === 'v1'), flagged: [], revisionRequests: [], summary: 'r1qa' }))
      // round-2 re-QA passes everything handed
      .mockImplementationOnce(passWhatever);
    redraftMock.mockImplementation(redraftAppend);

    const ctx = ctxWithRounds(2);
    const outcome = await runLeadChain(ctx, lead, emptyEnrichResult(), stubCoord());

    // (a) round-2 redraft got ONLY v2 — a rescued draft is never redrafted again
    expect(redraftMock).toHaveBeenCalledTimes(2);
    const round2Reqs = redraftMock.mock.calls[1]![1] as QaFlag[];
    expect(round2Reqs.map((r) => r.draft.variantId)).toEqual(['v2']);
    // round-2 redraft's package view carries v1's ROUND-1 REVISED body as the sibling, not the stale original
    const round2RedraftPkgs = redraftMock.mock.calls[1]![3] as DraftPackage[];
    expect(round2RedraftPkgs.flatMap((p) => p.drafts).find((d) => d.variantId === 'v1')!.body).toBe('v1 flawed+rev');
    // (b) the round-2 re-QA package also contains v1's round-1 revised body (the latestByKey accumulator)
    const round2QaPkgs = qaMock.mock.calls[2]![1] as DraftPackage[];
    expect(round2QaPkgs.flatMap((p) => p.drafts).find((d) => d.variantId === 'v1')!.body).toBe('v1 flawed+rev');
    // (c) final passed = exactly the two revised drafts, no duplicates, nothing flagged
    expect(outcome.qaPassed.map((d) => [d.variantId, d.body]).sort()).toEqual([
      ['v1', 'v1 flawed+rev'],
      ['v2', 'v2 flawed+rev+rev'],
    ]);
    expect(outcome.qaFlagged).toHaveLength(0);
    // (d) both rescues counted exactly once each (kills a `+= fixed`-inside-the-loop mutation → would be 3)
    expect(ctx.qaRescuedCount).toBe(2);
  });

  // The NEXT redraft gets the FRESHEST QA feedback, but the FINAL hold
  // reason keeps the ORIGINAL (classifyQaHold classifies on it; the fresh reason must not leak into the hold).
  it('knob=2 differing reasons: round-2 redraft receives the FRESH round-1 reason; the final hold keeps the ORIGINAL', async () => {
    const lead = makeQualifiedLead();
    const flawedDraft = aDraft('v1', 'flawed body');
    draftMock.mockResolvedValue([{ apolloContactId: CID, drafts: [flawedDraft] }] as DraftPackage[]);
    qaMock
      .mockImplementationOnce(async () => ({ passed: [], flagged: [], revisionRequests: [{ draft: flawedDraft, reason: 'ORIGINAL: unsourced stat' }], summary: 'revise' }))
      // round-1 re-QA still fails it, with a NEW reason
      .mockImplementationOnce(async (_c: RunContext, pkgs: DraftPackage[]) => ({ passed: [], flagged: [{ draft: pkgs[0]!.drafts[0]!, reason: 'FRESH: tone is off' }], revisionRequests: [], summary: 'r1' }))
      .mockImplementationOnce(stillFail); // round-2 fails too
    redraftMock.mockImplementation(redraftAppend);

    const ctx = ctxWithRounds(2);
    const outcome = await runLeadChain(ctx, lead, emptyEnrichResult(), stubCoord());

    const round2Reqs = redraftMock.mock.calls[1]![1] as QaFlag[];
    expect(round2Reqs).toHaveLength(1);
    expect(round2Reqs[0]!.reason).toBe('FRESH: tone is off'); // the Drafter fixes the LATEST complaint
    expect(outcome.holdReason).toContain('Still failing QA after 2 revisions — ORIGINAL: unsourced stat');
    expect(outcome.holdReason).not.toContain('FRESH'); // the fresh reason never leaks into the hold text
  });
});

// A mid-round agent throw must NOT discard COMPLETED rescues. The loop catches per round, keeps accumulated state, and flags
// still-pending drafts per how many FULL rounds actually completed.
describe('reviseOnce — a mid-round agent failure keeps completed state', () => {
  it('knob=2, round-2 redraft THROWS → the round-1 rescue is KEPT; the failure lands in runLog (not swallowed)', async () => {
    const lead = makeQualifiedLead();
    const v1 = aDraft('v1', 'v1 flawed');
    const v2 = aDraft('v2', 'v2 flawed');
    draftMock.mockResolvedValue([{ apolloContactId: CID, drafts: [v1, v2] }] as DraftPackage[]);
    qaMock
      .mockImplementationOnce(async () => ({ passed: [], flagged: [], revisionRequests: [{ draft: v1, reason: 'r1' }, { draft: v2, reason: 'r2' }], summary: 'revise' }))
      .mockImplementationOnce(async (_c: RunContext, pkgs: DraftPackage[]) => ({ passed: pkgs.flatMap((p) => p.drafts).filter((d) => d.variantId === 'v1'), flagged: [], revisionRequests: [], summary: 'r1qa' }));
    redraftMock.mockImplementationOnce(redraftAppend).mockRejectedValueOnce(new Error('SDK 529 overloaded'));

    const ctx = ctxWithRounds(2);
    const outcome = await runLeadChain(ctx, lead, emptyEnrichResult(), stubCoord());

    // the round-1 rescue SURVIVED the round-2 infra failure (an escaping throw would trip the caller's safe()
    // fallback, reverting the already-PASSED revision to a flagged original)
    expect(outcome.qaPassed.map((d) => [d.variantId, d.body])).toEqual([['v1', 'v1 flawed+rev']]);
    expect(ctx.qaRescuedCount).toBe(1);
    // v2 still holds, and the failure is visible in the run log — never swallowed silently
    expect(outcome.qaFlagged.some((d) => d.variantId === 'v2')).toBe(true);
    expect(ctx.runLog.some((g) => g.phase === 'qa:redraft' && /revision round 2 failed/.test(g.message) && /SDK 529/.test(g.message))).toBe(true);
  });

  it('knob=2, round-2 re-QA THROWS after a completed round 1 → the hold prefix counts COMPLETED rounds ("one revision")', async () => {
    const lead = makeQualifiedLead();
    const flawed = aDraft('v1', 'flawed body');
    draftMock.mockResolvedValue([{ apolloContactId: CID, drafts: [flawed] }] as DraftPackage[]);
    qaMock
      .mockImplementationOnce(async () => revise(flawed))
      .mockImplementationOnce(stillFail) // round-1 re-QA completes (fails the draft)
      .mockImplementationOnce(async () => { throw new Error('re-QA 500'); }); // round-2 re-QA throws
    redraftMock.mockImplementation(redraftAppend);

    const ctx = ctxWithRounds(2);
    const outcome = await runLeadChain(ctx, lead, emptyEnrichResult(), stubCoord());

    expect(outcome.qaPassed).toHaveLength(0);
    // ONE full round completed → "after one revision" (not the CONFIGURED 2); original reason intact
    expect(outcome.holdReason).toMatch(/Still failing QA after one revision — unsourced stat/);
    expect(ctx.runLog.some((g) => /revision round 2 failed/.test(g.message))).toBe(true);
  });

  it('round-1 redraft THROWS (no round completed) → holds with the PLAIN original reason, no prefix', async () => {
    const lead = makeQualifiedLead();
    const flawed = aDraft('v1', 'flawed body');
    draftMock.mockResolvedValue([{ apolloContactId: CID, drafts: [flawed] }] as DraftPackage[]);
    qaMock.mockImplementationOnce(async () => revise(flawed));
    redraftMock.mockRejectedValue(new Error('drafter down'));

    const ctx = ctxWithRounds(1);
    const outcome = await runLeadChain(ctx, lead, emptyEnrichResult(), stubCoord());

    expect(outcome.qaPassed).toHaveLength(0);
    // the same text as the safe() fallback: the original reason, unprefixed (no revision ever completed)
    expect(outcome.holdReason).toBe('unsourced stat — source or generalize');
    expect(outcome.holdReason).not.toContain('Still failing');
    expect(ctx.runLog.some((g) => /revision round 1 failed/.test(g.message) && /drafter down/.test(g.message))).toBe(true);
  });
});

describe('reviseOnce — rescued-by-revision telemetry accumulates across leads', () => {
  it('two sequential runLeadChain calls sharing one ctx, one rescue each → qaRescuedCount === 2 (kills `=` vs `+=`)', async () => {
    const flawed = aDraft('v1', 'flawed body');
    draftMock.mockResolvedValue([{ apolloContactId: CID, drafts: [flawed] }] as DraftPackage[]);
    const reviseFromPkg = async (_c: RunContext, pkgs: DraftPackage[]): Promise<QaResult> => ({ passed: [], flagged: [], revisionRequests: [{ draft: pkgs[0]!.drafts[0]!, reason: 'unsourced' }], summary: 'revise' });
    qaMock
      .mockImplementationOnce(reviseFromPkg) // lead 1: first QA → revise
      .mockImplementationOnce(passWhatever) //          re-QA rescues
      .mockImplementationOnce(reviseFromPkg) // lead 2: first QA → revise
      .mockImplementationOnce(passWhatever); //          re-QA rescues
    redraftMock.mockImplementation(redraftAppend);

    const ctx = ctxWithRounds(1);
    await runLeadChain(ctx, makeQualifiedLead(), emptyEnrichResult(), stubCoord());
    expect(ctx.qaRescuedCount).toBe(1);
    await runLeadChain(ctx, makeQualifiedLead(), emptyEnrichResult(), stubCoord());
    expect(ctx.qaRescuedCount).toBe(2);
  });
});
