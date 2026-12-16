// Fast single-agent harness for draftFollowup() (the follow-up generator).
//
// Mocks the runAgent SEAM to a canned Drafter result, then runs the REAL draftFollowup() so the input
// construction (single variant + per-contact fresh-hook exclusion) and the output stamping (isFollowup +
// touch_number, code-owned) execute for real — <1s, fully inert (no SDK/Apollo/Linear/Supabase).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';

vi.mock('../agents/run-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/run-agent')>();
  return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from '../agents/run-agent';
import { draftFollowup } from './draft';
import { makeRunContext, makeQualifiedLead, cannedDraftResult, emptyEnrichResult } from '../testkit/fixtures';

const mockRunAgent = runAgent as unknown as Mock;
// The Drafter input is JSON-stringified into runAgent({ input }); parse it back to assert what the agent saw.
const agentInput = () => JSON.parse((mockRunAgent.mock.calls[0]![0] as { input: string }).input);

beforeEach(() => mockRunAgent.mockReset().mockResolvedValue(cannedDraftResult({ channel: 'email', hookId: 'new-leader' })));

describe('draftFollowup() — the follow-up generator', () => {
  it('STAMPS isFollowup=true + the touch_number on every produced draft (code owns the touch axis)', async () => {
    const pkgs = await draftFollowup(makeRunContext(), makeQualifiedLead(), emptyEnrichResult(), { touchNumber: 3, excludeHooks: [] });
    const drafts = pkgs.flatMap((p) => p.drafts);
    expect(drafts.length).toBeGreaterThan(0);
    for (const d of drafts) {
      expect(d.isFollowup).toBe(true);
      expect(d.touchNumber).toBe(3); // Touch-3, regardless of what the agent returned (canned isFollowup=false)
    }
  });

  it('stamps a DETERMINISTIC variantId (followup-t<N>), overriding the model\'s — so a retry/concurrent re-gen is an idempotent upsert, not a duplicate', async () => {
    mockRunAgent.mockResolvedValue(cannedDraftResult({ channel: 'email', hookId: 'new-leader' })); // canned variantId is the model's
    const pkgs = await draftFollowup(makeRunContext(), makeQualifiedLead(), emptyEnrichResult(), { touchNumber: 3, excludeHooks: [] });
    for (const d of pkgs.flatMap((p) => p.drafts)) expect(d.variantId).toBe('followup-t3'); // not the model's free-form id
  });

  it('passes the per-contact fresh-hook exclusion to the Drafter as the lead.hooksUsedForContact', async () => {
    await draftFollowup(makeRunContext(), makeQualifiedLead(), emptyEnrichResult(), { touchNumber: 2, excludeHooks: ['new-leader', 'board-reporting'] });
    expect(agentInput().leads[0].hooksUsedForContact).toEqual(['new-leader', 'board-reporting']);
  });

  it('injects priorTouches (the sent-thread copy) into the Drafter context so a follow-up never repeats Touch-1', async () => {
    const priorTouches = [
      { touchNumber: 1, channel: 'email', hookId: 'new-leader', subject: 'Your new VP of Marketing', body: "Hi Jordan, we're Brightwater, attribution for B2B marketing teams (120+ companies)..." },
    ];
    await draftFollowup(makeRunContext(), makeQualifiedLead(), emptyEnrichResult(), { touchNumber: 2, excludeHooks: ['new-leader'], priorTouches });
    // the actual thread text reaches the agent, keyed per-lead alongside hooksUsedForContact
    expect(agentInput().leads[0].priorTouches).toEqual(priorTouches);
  });

  it('defaults priorTouches to [] when the scheduler passes none (a net-new-shaped follow-up)', async () => {
    await draftFollowup(makeRunContext(), makeQualifiedLead(), emptyEnrichResult(), { touchNumber: 2, excludeHooks: [] });
    expect(agentInput().leads[0].priorTouches).toEqual([]);
  });

  it('forces a SINGLE email variant for a follow-up (not the A/B Touch-1 count)', async () => {
    const ctx = makeRunContext(); // loadConfig() default emailAbVariantsCount is 2
    expect(ctx.config.emailAbVariantsCount).toBe(2);
    await draftFollowup(ctx, makeQualifiedLead(), emptyEnrichResult(), { touchNumber: 2, excludeHooks: [] });
    expect(agentInput().emailAbVariants).toBe(1); // the follow-up override
    expect(ctx.config.emailAbVariantsCount).toBe(2); // …without mutating the caller's config
  });

  it('still runs the real produce boundary (hook canonicalization) on the follow-up draft', async () => {
    mockRunAgent.mockResolvedValue(cannedDraftResult({ channel: 'email', hookId: 'board-reporting-retail' })); // off-catalog one-off
    const pkgs = await draftFollowup(makeRunContext(), makeQualifiedLead(), emptyEnrichResult(), { touchNumber: 2, excludeHooks: [] });
    expect(pkgs[0]!.drafts[0]!.hookId).toBe('board-reporting'); // canonicalized by scrubDraft
  });

  it('rejects touchNumber < 2 — a follow-up must not share Touch-1\'s identity (0013), never calls the agent', async () => {
    for (const bad of [1, 0, -1, 1.5]) {
      await expect(
        draftFollowup(makeRunContext(), makeQualifiedLead(), emptyEnrichResult(), { touchNumber: bad, excludeHooks: [] }),
      ).rejects.toThrow(/touchNumber must be an integer >= 2/i);
    }
    expect(mockRunAgent).not.toHaveBeenCalled(); // guard trips before any draft is generated
  });
});
