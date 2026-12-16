// Fast single-agent harness for the AE/Qualify phase.
//
// Mocks runAgent to a canned, schema-valid AE result and runs the REAL qualify() so the code-enforced
// pursue/min-score gate, per-segment top-N, and hook-id normalization all execute — in <1s, fully inert.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';

vi.mock('../agents/run-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/run-agent')>();
  return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from '../agents/run-agent';
import { qualify, qualifySegment } from './qualify';
import { QualifyResultSchema } from '../agents/schemas';
import { makeRunContext, makeCandidateContact, makeCandidatePool, cannedQualifyResult } from '../testkit/fixtures';

const mockRunAgent = runAgent as unknown as Mock;
const hookGaps = (ctx: { runLog: Array<{ message: string }> }) => ctx.runLog.filter((g) => g.message.includes('hook collapsed'));

beforeEach(() => mockRunAgent.mockReset());

describe('qualify() fast harness — gate, quota, and produce boundary over a canned AE result', () => {
  it('keeps a pursue lead at/above the min score and assigns a canonical hook id', async () => {
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ assignedHookId: 'new-leader', disposition: 'pursue', score: 85 }));
    const ctx = makeRunContext();
    const leads = await qualify(ctx, makeCandidatePool([makeCandidateContact()]));
    expect(leads).toHaveLength(1);
    expect(leads[0]!.assignedHookId).toBe('new-leader');
    expect(hookGaps(ctx)).toHaveLength(0);
    expect(mockRunAgent).toHaveBeenCalledTimes(1); // one segment → one AE call
  });

  it('drops a lead the agent did not mark pursue (code gate is authoritative)', async () => {
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ disposition: 'nurture', score: 85 }));
    const ctx = makeRunContext();
    const leads = await qualify(ctx, makeCandidatePool([makeCandidateContact()]));
    expect(leads).toHaveLength(0);
  });

  it('drops a pursue lead scored below minScoreToPursue', async () => {
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ disposition: 'pursue', score: 50 })); // default min is 60
    const ctx = makeRunContext();
    const leads = await qualify(ctx, makeCandidatePool([makeCandidateContact()]));
    expect(leads).toHaveLength(0);
  });

  it('canonicalizes an off-catalog assigned hook id and logs the collapse', async () => {
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ assignedHookId: 'crm-cleanup-conversion', disposition: 'pursue', score: 85 }));
    const ctx = makeRunContext();
    const leads = await qualify(ctx, makeCandidatePool([makeCandidateContact()]));
    expect(leads).toHaveLength(1);
    expect(leads[0]!.assignedHookId).toBe('dirty-crm');
    const gaps = hookGaps(ctx);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.message).toContain("'crm-cleanup-conversion' -> 'dirty-crm'");
  });
});

describe('qualifySegment directive (re-engage)', () => {
  it('PREPENDS the directive to the AE task; a no-directive call starts with the normal task', async () => {
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ disposition: 'pursue', score: 85 }));
    const ctx = makeRunContext();
    await qualifySegment(ctx, makeCandidatePool([makeCandidateContact()]), { directive: 'ZZ-DIRECTIVE. ' });
    const withDirective = JSON.parse((mockRunAgent.mock.calls[0]![0] as { input: string }).input);
    expect(withDirective.task.startsWith('ZZ-DIRECTIVE. ')).toBe(true);
    expect(withDirective.task).toContain('Score every candidate'); // the normal task still follows

    mockRunAgent.mockClear();
    await qualifySegment(ctx, makeCandidatePool([makeCandidateContact()]));
    const noDirective = JSON.parse((mockRunAgent.mock.calls[0]![0] as { input: string }).input);
    expect(noDirective.task.startsWith('Score every candidate')).toBe(true); // no leading directive
  });
});

describe('salesRoundupTranscripts injection', () => {
  it('passes ctx.salesRoundupTranscripts into the AE input verbatim, with the context note in the task', async () => {
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ disposition: 'pursue', score: 85 }));
    const ctx = makeRunContext({ salesRoundupTranscripts: 'WEEK 42 — fintech landing; crypto cooling.' });
    await qualify(ctx, makeCandidatePool([makeCandidateContact()]));
    const input = JSON.parse((mockRunAgent.mock.calls[0]![0] as { input: string }).input);
    expect(input.salesRoundupTranscripts).toBe('WEEK 42 — fintech landing; crypto cooling.');
    expect(input.task).toContain('WEEK-OVER-WEEK CONTEXT');
  });

  it('injects null when no transcripts are loaded (absence is not a penalty)', async () => {
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ disposition: 'pursue', score: 85 }));
    const ctx = makeRunContext(); // salesRoundupTranscripts defaults to null
    await qualify(ctx, makeCandidatePool([makeCandidateContact()]));
    const input = JSON.parse((mockRunAgent.mock.calls[0]![0] as { input: string }).input);
    expect(input.salesRoundupTranscripts).toBeNull();
  });
});

// audiences.md feeds the AE's ICP Fit scoring for segments that opt in (useAudiencesDoc).
describe('audiencesDoc injection', () => {
  it('injects audiences.md into the AE input for a segment that uses it', async () => {
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ disposition: 'pursue', score: 85 }));
    const ctx = makeRunContext();
    const contact = makeCandidateContact({ segmentKey: 'b2b_software' });
    await qualify(ctx, makeCandidatePool([contact]));
    const input = JSON.parse((mockRunAgent.mock.calls[0]![0] as { input: string }).input);
    expect(typeof input.audiencesDoc).toBe('string');
    expect(input.audiencesDoc).toContain('How agents use this file');
    expect(input.task).toContain('AUDIENCES (the `audiencesDoc` field)');
  });

  it('skips audiences.md entirely for a segment that opts out', async () => {
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ disposition: 'pursue', score: 85 }));
    const ctx = makeRunContext();
    const contact = makeCandidateContact({ segmentKey: 'agencies' });
    await qualify(ctx, makeCandidatePool([contact]));
    const input = JSON.parse((mockRunAgent.mock.calls[0]![0] as { input: string }).input);
    expect(input).not.toHaveProperty('audiencesDoc');
    expect(input.task).not.toContain('AUDIENCES (the `audiencesDoc` field)');
  });

  it('passes the company doc and the profile rubric to the AE', async () => {
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ disposition: 'pursue', score: 85 }));
    const ctx = makeRunContext();
    await qualify(ctx, makeCandidatePool([makeCandidateContact()]));
    const input = JSON.parse((mockRunAgent.mock.calls[0]![0] as { input: string }).input);
    expect(input.companyDoc).toContain('Brightwater Data');
    expect(Object.keys(input.rubric)).toEqual(['icpFit', 'signalStrength', 'timing', 'reachability', 'strategicValue']);
    expect(input.rubric.icpFit.label).toBe('ICP Fit');
  });
});

describe('fixture self-validation — canned payloads honor the live schema', () => {
  it('cannedQualifyResult parses under QualifyResultSchema', () => {
    expect(() => QualifyResultSchema.parse(cannedQualifyResult({ assignedHookId: 'crm-cleanup-conversion' }))).not.toThrow();
  });
});

// The `deprioritization` field reaches the AE only when the segment has a size floor, and the code-side
// clamp (clampDeprioritizedSegment) applies after the AE result comes back, using the segment's own
// account record for employeeCount.
describe('size floors — AE input injection and post-AE clamp wiring', () => {
  const inputOf = () => JSON.parse((mockRunAgent.mock.calls[0]![0] as { input: string }).input);
  const poolWith = (contact: ReturnType<typeof makeCandidateContact>, employeeCount: number) => ({
    accounts: [
      {
        ref: contact.accountRef,
        companyName: contact.companyName,
        triggerSignal: contact.triggerSignal,
        signalSource: contact.signalSource,
        icpFitRationale: contact.icpFitRationale,
        employeeCount,
      },
    ],
    contacts: [contact],
    keyInsights: [],
  });

  it('injects nothing for a segment without a floor', async () => {
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ disposition: 'pursue', score: 85 }));
    await qualify(makeRunContext(), makeCandidatePool([makeCandidateContact({ segmentKey: 'b2b_software' })]));
    expect(inputOf()).not.toHaveProperty('deprioritization');
  });

  it('injects the segment-wide floor for agencies', async () => {
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ disposition: 'pursue', score: 85 }));
    await qualify(makeRunContext(), makeCandidatePool([makeCandidateContact({ segmentKey: 'agencies' })]));
    expect(inputOf().deprioritization).toEqual([
      { segment: 'agencies', minEmployees: 15, reason: expect.any(String) },
    ]);
  });

  it('injects the vertical-scoped floor for fintech, with its keywords and exception', async () => {
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ disposition: 'pursue', score: 85 }));
    await qualify(makeRunContext(), makeCandidatePool([makeCandidateContact({ segmentKey: 'fintech' })]));
    expect(inputOf().deprioritization).toEqual([
      {
        segment: 'fintech',
        minEmployees: 50,
        appliesToVerticals: ['crypto', 'blockchain', 'web3'],
        exceptVerticals: ['payments'],
        reason: expect.any(String),
      },
    ]);
  });

  it('injects nothing anywhere when the profile has no floors', async () => {
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ disposition: 'pursue', score: 85 }));
    const base = makeRunContext().config;
    const segments = base.sourcing.segments.map(({ sizeFloor: _drop, ...s }) => s);
    const ctx = makeRunContext({ config: { ...base, sourcing: { ...base.sourcing, segments } } });
    await qualify(ctx, makeCandidatePool([makeCandidateContact({ segmentKey: 'agencies' })]));
    expect(inputOf()).not.toHaveProperty('deprioritization');
  });

  it('the post-AE clamp drops an A-tier lead below the floor out of the pursued output', async () => {
    const contact = makeCandidateContact({ segmentKey: 'agencies', accountRef: 'acct_small' });
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ disposition: 'pursue', score: 90, contact }));
    // The pursue gate needs disposition 'pursue' AND score >= min. The clamp forces 'nurture', so the
    // lead is excluded from qualify()'s pursued output.
    const leads = await qualify(makeRunContext(), poolWith(contact, 8));
    expect(leads).toHaveLength(0);
  });

  it('the post-AE clamp leaves an above-floor lead pursued and untouched', async () => {
    const contact = makeCandidateContact({ segmentKey: 'agencies', accountRef: 'acct_big' });
    mockRunAgent.mockResolvedValue(cannedQualifyResult({ disposition: 'pursue', score: 90, contact }));
    const leads = await qualify(makeRunContext(), poolWith(contact, 500));
    expect(leads).toHaveLength(1);
    expect(leads[0]!.tier).toBe('A');
    expect(leads[0]!.disposition).toBe('pursue');
  });

  // The tests above mock runAgent directly, so the canned lead's segmentKey never crosses a zod boundary.
  // This one round-trips the canned result through the real schema, as run-agent.ts's submit_result
  // handler does, so the stripped-segmentKey path is exercised end to end.
  it('the post-AE clamp still fires when the AE result has been through the schema (production path)', async () => {
    const contact = makeCandidateContact({ segmentKey: 'agencies', accountRef: 'acct_small' });
    const parsed = QualifyResultSchema.parse(cannedQualifyResult({ disposition: 'pursue', score: 90, contact }));
    // Sanity: the schema really strips segmentKey, else this test would pass for the wrong reason.
    expect((parsed.leads[0]!.contact as { segmentKey?: string }).segmentKey).toBeUndefined();
    mockRunAgent.mockResolvedValue(parsed);
    // The trusted local pool still carries segmentKey; the clamp must read it from there.
    const leads = await qualify(makeRunContext(), poolWith(contact, 8));
    expect(leads).toHaveLength(0);
  });
});
