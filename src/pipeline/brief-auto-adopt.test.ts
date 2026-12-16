// Auto-adopt: the machine promotes a MECHANICAL rule into the binding tier only when CODE verifies
// the operator's own edits demonstrated it on ≥5 DISTINCT drafts. The acceptance set, most
// safety-critical first:
//   • strategy-class NEVER auto-adopts, no matter how many examples (code filter, not prompt);
//   • the operator's `unadopt` veto latches FOREVER against auto re-adoption;
//   • the Analyst's arithmetic is never trusted (fake/verbatim ids and 5-ids-3-drafts don't qualify);
//   • flag off ⇒ nothing anywhere (no verification read, no write, no render);
//   • an auto-promotion is never silent (the brief names it with the reversal affordance).

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../agents/run-agent', () => ({ runAgent: vi.fn() }));
vi.mock('../agents/tool-allowlist', () => ({
  wiringFor: vi.fn(() => ({ tools: [], allowedToolNames: [], disallowedToolNames: [] })),
}));
vi.mock('../integrations/supabase', () => ({
  appendLearningsWithRetry: vi.fn(),
  verifyDraftEditCitations: vi.fn().mockResolvedValue([]),
  // transitive named exports (the fixtures' no-spend CreditAccountant imports these; never called here)
  getMonthlyCreditsSpent: vi.fn().mockResolvedValue(0),
  recordCreditSpend: vi.fn().mockResolvedValue(undefined),
}));

import { brief, AUTO_ADOPT_MIN_DISTINCT_DRAFTS, type BriefArgs } from './brief';
import { runAgent } from '../agents/run-agent';
import { appendLearningsWithRetry, verifyDraftEditCitations } from '../integrations/supabase';
import { makeRunContext, emptyEnrichResult } from '../testkit/fixtures';
import { strategyId } from './strategy-id';
import type { Coordinator } from '../orchestrator/coordinator';
import type { StageResult } from './types';

const mRunAgent = runAgent as unknown as ReturnType<typeof vi.fn>;
const mAppendRetry = appendLearningsWithRetry as unknown as ReturnType<typeof vi.fn>;
const mVerify = verifyDraftEditCitations as unknown as ReturnType<typeof vi.fn>;

let writtenBuilds: Array<{ content: Record<string, unknown>; summary?: string; writtenBy?: string }> = [];
let parentContent: Record<string, unknown> = {};
/** Faithful 0020 fake: build runs TWICE on the same parent (CAS retry) — purity asserted. */
const fakeAppendRetry = async (
  build: (p: { version: number; content: Record<string, unknown> } | null) => { content: Record<string, unknown>; summary?: string; writtenBy?: string } | null,
) => {
  const parent = { version: 7, content: parentContent };
  const first = build(parent);
  const second = build(parent);
  expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  if (second === null) return { version: parent.version, wrote: false };
  writtenBuilds.push(second);
  return { version: parent.version + 1, wrote: true };
};

const minimalStage = (): StageResult => ({
  emailDrafts: [],
  sendQueue: [],
  apolloUpserts: 0,
  supabaseUpserts: 0,
  sheetRefreshed: false,
  dashboard: { qualifiedByTier: { A: 0, B: 0, C: 0, D: 0 }, byChannel: { email: 0, linkedin: 0, x: 0 }, notes: [] },
  strategyRecs: [],
  gaps: [],
});

const makeArgs = (over: Partial<BriefArgs> = {}): BriefArgs => ({
  leads: [],
  heldByPm: [],
  heldAtQa: [],
  keyInsights: [],
  stage: minimalStage(),
  enrich: emptyEnrichResult(),
  coordinator: { ensureTitledTicket: vi.fn().mockResolvedValue('T-1') } as unknown as Coordinator,
  gaps: [],
  ...over,
});

const RULE = 'never use em-dashes in subjects';
const RULE_ID = strategyId('R', RULE);

/** ctx with the flag on (and optional run-start learnings). */
const flagOnCtx = (learningsContent: Record<string, unknown> = {}) => {
  const ctx = makeRunContext({ learnings: { version: 3, content: learningsContent } });
  ctx.config.autoAdoptMechanicalEnabled = true;
  return ctx;
};

/** Analyst result carrying one editPatterns entry. */
const analystWith = (patterns: Array<{ pattern: string; class: 'mechanical' | 'strategy'; draftEditIds: string[] }>) => ({
  analystNote: 'note',
  strategyRecs: [],
  editPatterns: patterns,
});

/** N verified citations across N distinct drafts. */
const verified = (n: number, distinct = n) =>
  Array.from({ length: n }, (_, i) => ({ id: `de_${i}`, draftId: `draft_${i % distinct}` }));

const adoptedList = (b: { content: Record<string, unknown> }) => (b.content.adoptedStrategy ?? []) as Array<Record<string, unknown>>;

beforeEach(() => {
  vi.clearAllMocks();
  writtenBuilds = [];
  parentContent = {};
  mAppendRetry.mockImplementation(fakeAppendRetry);
  mVerify.mockResolvedValue([]);
  mRunAgent.mockResolvedValue(analystWith([]));
});

describe('auto-adopt — the qualifying path', () => {
  it('a mechanical pattern with 5 code-verified DISTINCT drafts adopts exactly one entry and renders the sign-off line', async () => {
    mRunAgent.mockResolvedValue(analystWith([{ pattern: RULE, class: 'mechanical', draftEditIds: ['a', 'b', 'c', 'd', 'e'] }]));
    mVerify.mockResolvedValue(verified(5));

    const mb = await brief(flagOnCtx(), makeArgs());

    expect(mVerify).toHaveBeenCalledWith(['a', 'b', 'c', 'd', 'e']);
    const adopted = adoptedList(writtenBuilds[0]!);
    expect(adopted).toHaveLength(1);
    expect(adopted[0]).toMatchObject({ id: RULE_ID, recommendation: RULE, class: 'mechanical', adoptedBy: 'auto', ticket: null });
    expect(adopted[0]!.citedDraftEdits).toEqual(['de_0', 'de_1', 'de_2', 'de_3', 'de_4']);
    // never silent: the brief names the promotion + the reversal affordance
    expect(mb.needsSignOff.autoAdoptedMechanical).toEqual([{ id: RULE_ID, rule: RULE, distinctDrafts: 5 }]);
    expect(mb.markdown).toContain(`Auto-adopted mechanical rule [${RULE_ID}]`);
    expect(mb.markdown).toContain(`unadopt ${RULE_ID}`);
  });

  it('an id the Analyst ALSO proposed as an ordinary rec is dropped from the persisted pending recs (post-adopt re-filter)', async () => {
    mRunAgent.mockResolvedValue({
      analystNote: 'n',
      strategyRecs: [{ recommendation: RULE, supportingData: 'dup of the mechanical pattern' }],
      editPatterns: [{ pattern: RULE, class: 'mechanical', draftEditIds: ['a', 'b', 'c', 'd', 'e'] }],
    });
    mVerify.mockResolvedValue(verified(5));

    await brief(flagOnCtx(), makeArgs());

    const pending = (writtenBuilds[0]!.content.pendingStrategyRecs ?? []) as Array<{ id: string }>;
    expect(pending.find((r) => r.id === RULE_ID)).toBeUndefined(); // adopted now — must not re-render as pending
  });
});

describe('auto-adopt — the gates that keep the machine honest', () => {
  it('STRATEGY-class never auto-adopts, even with 50 verified examples (code filter, not prompt)', async () => {
    mRunAgent.mockResolvedValue(analystWith([{ pattern: 'always lead with dirty-crm hooks', class: 'strategy', draftEditIds: Array.from({ length: 50 }, (_, i) => `x${i}`) }]));
    mVerify.mockResolvedValue(verified(50));

    const mb = await brief(flagOnCtx(), makeArgs());

    expect(mVerify).not.toHaveBeenCalled(); // filtered before any read
    expect(adoptedList(writtenBuilds[0]!)).toHaveLength(0);
    expect(mb.needsSignOff.autoAdoptedMechanical).toEqual([]);
  });

  it('5 cited ids that map to only 3 DISTINCT drafts do not qualify (distinct-draft threshold)', async () => {
    mRunAgent.mockResolvedValue(analystWith([{ pattern: RULE, class: 'mechanical', draftEditIds: ['a', 'b', 'c', 'd', 'e'] }]));
    mVerify.mockResolvedValue(verified(5, 3)); // 5 rows, 3 distinct draft_ids

    const mb = await brief(flagOnCtx(), makeArgs());

    expect(adoptedList(writtenBuilds[0]!)).toHaveLength(0);
    expect(mb.needsSignOff.autoAdoptedMechanical).toEqual([]);
    expect(mb.runSummary.gaps.some((g) => /auto-adopt declined/.test(g))).toBe(true); // declined loudly, not silently
  });

  it('hallucinated/verbatim citations do not qualify (verification returns fewer rows than cited)', async () => {
    mRunAgent.mockResolvedValue(analystWith([{ pattern: RULE, class: 'mechanical', draftEditIds: ['a', 'b', 'c', 'd', 'e'] }]));
    mVerify.mockResolvedValue(verified(2)); // only 2 of the 5 cited ids are real edits

    await brief(flagOnCtx(), makeArgs());
    expect(adoptedList(writtenBuilds[0]!)).toHaveLength(0);
  });

  it("the operator's unadopt VETO latches forever: a still-satisfied pattern does not re-adopt", async () => {
    mRunAgent.mockResolvedValue(analystWith([{ pattern: RULE, class: 'mechanical', draftEditIds: ['a', 'b', 'c', 'd', 'e'] }]));
    mVerify.mockResolvedValue(verified(5));
    parentContent = { unadoptedIds: [RULE_ID] }; // the freshest parent carries the veto

    const mb = await brief(flagOnCtx({ unadoptedIds: [RULE_ID] }), makeArgs());

    expect(adoptedList(writtenBuilds[0]!)).toHaveLength(0);
    expect(mb.needsSignOff.autoAdoptedMechanical).toEqual([]); // render side respects the run-start veto too
  });

  it('an already-adopted id is a membership no-op (no duplicate entry on a nightly re-derivation)', async () => {
    const existing = { id: RULE_ID, recommendation: RULE, adoptedAt: 'earlier', adoptedBy: 'auto' };
    mRunAgent.mockResolvedValue(analystWith([{ pattern: RULE, class: 'mechanical', draftEditIds: ['a', 'b', 'c', 'd', 'e'] }]));
    mVerify.mockResolvedValue(verified(5));
    parentContent = { adoptedStrategy: [existing] };

    await brief(flagOnCtx({ adoptedStrategy: [existing] }), makeArgs());

    const adopted = adoptedList(writtenBuilds[0]!);
    expect(adopted).toHaveLength(1);
    expect(adopted[0]!.adoptedAt).toBe('earlier'); // the original entry, untouched
  });

  it('flag OFF: no verification read, no adoption, no render line — even with a qualifying pattern', async () => {
    mRunAgent.mockResolvedValue(analystWith([{ pattern: RULE, class: 'mechanical', draftEditIds: ['a', 'b', 'c', 'd', 'e'] }]));
    mVerify.mockResolvedValue(verified(5));

    const ctx = makeRunContext(); // autoAdoptMechanicalEnabled defaults false
    const mb = await brief(ctx, makeArgs());

    expect(mVerify).not.toHaveBeenCalled();
    expect(adoptedList(writtenBuilds[0]!)).toHaveLength(0);
    expect(mb.needsSignOff.autoAdoptedMechanical).toEqual([]);
    expect(mb.markdown).not.toContain('Auto-adopted');
  });

  it('a verification READ failure declines that pattern with a gap — never blocks the brief or other patterns', async () => {
    mRunAgent.mockResolvedValue(
      analystWith([
        { pattern: 'rule that fails verification', class: 'mechanical', draftEditIds: ['x'] },
        { pattern: RULE, class: 'mechanical', draftEditIds: ['a', 'b', 'c', 'd', 'e'] },
      ]),
    );
    mVerify.mockRejectedValueOnce(new Error('pg down')).mockResolvedValueOnce(verified(5));

    const mb = await brief(flagOnCtx(), makeArgs());

    expect(adoptedList(writtenBuilds[0]!)).toHaveLength(1); // the healthy pattern still adopted
    expect(mb.runSummary.gaps.some((g) => /auto-adopt verification failed/.test(g))).toBe(true);
  });

  it('the threshold constant is 5 distinct drafts', () => {
    expect(AUTO_ADOPT_MIN_DISTINCT_DRAFTS).toBe(5);
  });
});

describe('auto-adopt — cap eviction parity', () => {
  it('pushing past the 25-directive cap names the evicted ids in a gap (never a silent binding→non-binding downgrade)', async () => {
    const existing = Array.from({ length: 25 }, (_, i) => ({ id: `R-old${String(i).padStart(3, '0')}`, recommendation: `old rule ${i}`, adoptedAt: 'earlier' }));
    mRunAgent.mockResolvedValue(analystWith([{ pattern: RULE, class: 'mechanical', draftEditIds: ['a', 'b', 'c', 'd', 'e'] }]));
    mVerify.mockResolvedValue(verified(5));
    parentContent = { adoptedStrategy: existing };

    const mb = await brief(flagOnCtx({ adoptedStrategy: existing }), makeArgs());

    const adopted = adoptedList(writtenBuilds[0]!);
    expect(adopted).toHaveLength(25); // capped
    expect(adopted.at(-1)).toMatchObject({ id: RULE_ID }); // the new auto rule survives (appended last)
    expect(adopted.find((a) => a.id === 'R-old000')).toBeUndefined(); // the oldest was evicted…
    expect(mb.runSummary.gaps.some((g) => /cap eviction/.test(g) && /R-old000/.test(g))).toBe(true); // …and NAMED
  });
});

// ── Brief-side experiment wiring (flag-gated readouts + X- id stamping + distinct render) ──
describe('brief experiment wiring', () => {
  it('flag OFF: no readout read even with active experiments on the ledger; no experimentReadouts input key', async () => {
    const active = { id: 'X-aaaaaa', hypothesis: 'h', directive: 'd', targetCell: {}, sampleTarget: 10, status: 'active', adoptedAt: 't', ticket: 'T' };
    const ctx = makeRunContext({ learnings: { version: 1, content: { experiments: [active] } } });
    await brief(ctx, makeArgs());
    const input = JSON.parse(mRunAgent.mock.calls[0]![0].input as string);
    expect(input.experimentReadouts).toBeUndefined();
  });

  it('an experiment-kind rec is stamped X- over its HYPOTHESIS and renders distinctly with the run affordance', async () => {
    mRunAgent.mockResolvedValue({
      analystNote: 'n',
      strategyRecs: [{ recommendation: 'Run the fintech email test', supportingData: 's', kind: 'experiment', hypothesis: 'fintech email converts 2x', directive: 'prefer', targetCell: { channel: 'email' }, sampleTarget: 15 }],
      editPatterns: [],
    });
    const xId = strategyId('X', 'fintech email converts 2x');

    const mb = await brief(makeRunContext(), makeArgs());

    expect(mb.markdown).toContain(`🧪 Experiment [${xId}]`);
    expect(mb.markdown).toContain('fintech email converts 2x');
    expect(mb.markdown).toContain('adopt X-'); // the affordance names the experiment grammar
  });

  it('an ordinary rec still stamps R- (kind default)', async () => {
    mRunAgent.mockResolvedValue({ analystNote: 'n', strategyRecs: [{ recommendation: 'plain rec', supportingData: 's' }], editPatterns: [] });
    const mb = await brief(makeRunContext(), makeArgs());
    expect(mb.markdown).toContain(`Strategy [${strategyId('R', 'plain rec')}]`);
    expect(mb.markdown).not.toContain('🧪');
  });
});
