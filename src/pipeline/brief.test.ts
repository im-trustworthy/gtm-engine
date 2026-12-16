// Integration test — exercises the REAL brief() learnings-append call site (not just the carry helper one
// level below). Pins: (1) every PERSISTENT_LEARNINGS_KEYS value is carried from the CAS PARENT (the freshest
// version appendLearningsWithRetry hands the build callback — NOT the run-start ctx.learnings snapshot);
// (2) unregistered keys are dropped (the nightly clobber is intentional); (3) `pendingStrategyRecs` is REPLACED
// by the fresh Analyst output (stale active recs lose — recommend-only); (4) `exhaustionLedger` comes from its OWN
// carry path (rolled off run-start ctx.learnings), never the parent's stale copy; (5) the build callback is pure
// (the fake runs it twice, as a CAS retry would); (6) the freshly-built keys stay DISJOINT from the registry —
// the carried value always wins, so a registered built-key would be silently overwritten with stale state.
//
// Catches: swapped carry args, a wrong parent source, or deletion of the carryForwardPersistent call-site wrapper.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../agents/run-agent', () => ({ runAgent: vi.fn() }));
vi.mock('../agents/tool-allowlist', () => ({
  wiringFor: vi.fn(() => ({ tools: [], allowedToolNames: [], disallowedToolNames: [] })),
}));
vi.mock('../integrations/supabase', () => ({
  appendLearningsWithRetry: vi.fn(),
  // transitive named exports (the fixtures' no-spend CreditAccountant imports these; never called here)
  getMonthlyCreditsSpent: vi.fn().mockResolvedValue(0),
  recordCreditSpend: vi.fn().mockResolvedValue(undefined),
}));

import { brief, dropAdopted, PERSISTENT_LEARNINGS_KEYS, type BriefArgs } from './brief';
import { runAgent } from '../agents/run-agent';
import { appendLearningsWithRetry } from '../integrations/supabase';
import { makeRunContext, emptyEnrichResult } from '../testkit/fixtures';
import { strategyId } from './strategy-id';
import type { Coordinator } from '../orchestrator/coordinator';
import type { StageResult, ExhaustionLedgerEntry, StrategyRec } from './types';

const mRunAgent = runAgent as unknown as ReturnType<typeof vi.fn>;
const mAppendRetry = appendLearningsWithRetry as unknown as ReturnType<typeof vi.fn>;

const REGISTERED: readonly string[] = PERSISTENT_LEARNINGS_KEYS.map((k) => k.key);
/** The keys brief() builds FRESH each night (see the content literal in brief.ts). Must stay disjoint from the
 *  registry — for a registered key the carried active value always wins over the freshly-built one. */
const FRESH_BUILT_KEYS = ['pendingStrategyRecs', 'analystNote', 'hookPerformance', 'conversionByTier', 'exhaustionLedger'];

const ledgerEntry = (account: string): ExhaustionLedgerEntry => ({ branch: 'close', outcome: 'no_response', account, accountTier: 'A' });

// Correct-shape values for ALL 8 registered keys, as the CAS parent (freshest active version) carries them.
const parentRegisteredValues: Record<string, unknown> = {
  operatorCoaching: [{ ticket: 'GTM-9', rule: 'never fabricate a partnership' }],
  operatorCoachingSeen: ['GTM-9|hallucination'],
  adoptedStrategy: [{ id: 'S1', directive: 'lead with event coverage' }],
  unadoptedIds: ['S0'],
  adoptGestureSeen: ['GTM-9|2026-07-01T00:00:00.000Z'],
  experiments: [{ id: 'E1', status: 'running' }],
  pendingConsolidation: { mergeInto: 'L1', drop: ['L2', 'L3'] },
  retiredLessons: [{ id: 'L0', reason: 'superseded' }],
};

const parentContent: Record<string, unknown> = {
  ...parentRegisteredValues,
  junkKey: ['unregistered — must be dropped'],
  pendingStrategyRecs: [{ recommendation: 'STALE REC', supportingData: 'old' }],
  exhaustionLedger: [ledgerEntry('StaleParentCo')], // stale active copy — must NOT win over the rolled ledger
};

/** Learnings versions actually WRITTEN through the faithful appendLearningsWithRetry fake. */
let writtenBuilds: Array<{ content: Record<string, unknown>; summary?: string; writtenBy?: string }> = [];
/** Faithful fake of the 0020 retry contract: hand the build callback the FRESHEST parent and — like a real CAS
 *  retry — run it TWICE, asserting both passes produce identical content (purity), then persist the second. */
const fakeAppendRetry = async (
  build: (p: { version: number; content: Record<string, unknown> } | null) => { content: Record<string, unknown>; summary?: string; writtenBy?: string } | null,
) => {
  const parent = { version: 7, content: parentContent };
  const first = build(parent);
  const second = build(parent); // CAS retry re-runs the callback on the re-read parent
  expect(JSON.stringify(second)).toBe(JSON.stringify(first)); // build callback must be pure/idempotent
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

beforeEach(() => {
  vi.clearAllMocks();
  writtenBuilds = [];
  mAppendRetry.mockImplementation(fakeAppendRetry);
  mRunAgent.mockResolvedValue({
    analystNote: 'fresh analyst note',
    strategyRecs: [{ recommendation: 'FRESH REC', supportingData: 'new' }],
  });
});

describe('brief() learnings append — integration (real call site, faithful CAS fake)', () => {
  it('carries all registered keys from the CAS parent, drops junk, replaces pendingStrategyRecs, rolls exhaustionLedger from ctx', async () => {
    // Run-start ctx.learnings deliberately DIVERGES from the CAS parent: a stale coaching copy (must NOT be the
    // carry source) and the prior exhaustion ledger (MUST be the roll source — its own carry path).
    const ctx = makeRunContext({
      learnings: {
        version: 3,
        content: { operatorCoaching: [{ ticket: 'CTX-STALE' }], exhaustionLedger: [ledgerEntry('CtxPriorCo')] },
      },
      exhaustionLedger: [ledgerEntry('NewThisRunCo')],
    });

    await brief(ctx, makeArgs());

    expect(writtenBuilds).toHaveLength(1);
    const captured = writtenBuilds[0]!.content;

    // (1) every registered key survives, valued from the CAS PARENT (not the run-start ctx.learnings snapshot)
    for (const { key } of PERSISTENT_LEARNINGS_KEYS) {
      expect(captured[key], `registered key "${key}" must be carried from the CAS parent`).toEqual(parentRegisteredValues[key]);
    }
    expect(captured.operatorCoaching).not.toEqual([{ ticket: 'CTX-STALE' }]); // wrong-parent-source guard

    // (2) unregistered keys are clobbered (intentional)
    expect('junkKey' in captured).toBe(false);

    // (3) pendingStrategyRecs = the FRESH Analyst output, stamped with its deterministic id; the stale
    //     active copy loses (recommend-only)
    expect(captured.pendingStrategyRecs).toEqual([{ id: strategyId('R', 'FRESH REC'), recommendation: 'FRESH REC', supportingData: 'new' }]);
    expect(captured.analystNote).toBe('fresh analyst note');

    // (4) exhaustionLedger rides its OWN carry path: rolled from run-start ctx.learnings + this run's entries —
    //     the CAS parent's stale copy must not overwrite it
    expect(captured.exhaustionLedger).toEqual([ledgerEntry('CtxPriorCo'), ledgerEntry('NewThisRunCo')]);

    // metadata sanity: single-writer PM
    expect(writtenBuilds[0]!.writtenBy).toBe('PM');
  });

  it('DISJOINTNESS: no freshly-built key is registered, and the written content is exactly built ∪ carried', async () => {
    const ctx = makeRunContext({ exhaustionLedger: [ledgerEntry('NewThisRunCo')] });
    await brief(ctx, makeArgs());
    const captured = writtenBuilds[0]!.content;

    // The precedence contract (registry docblock): carried always wins, so built keys must never be registered.
    for (const k of FRESH_BUILT_KEYS) {
      expect(REGISTERED, `freshly-built key "${k}" must NOT be in PERSISTENT_LEARNINGS_KEYS`).not.toContain(k);
    }
    // And derived from the real written content: keys minus carried = exactly the 5 fresh-built keys (this also
    // re-proves the junk key was dropped and pins any future call-site key addition to a conscious decision here).
    const derivedBuilt = Object.keys(captured).filter((k) => !REGISTERED.includes(k)).sort();
    expect(derivedBuilt).toEqual([...FRESH_BUILT_KEYS].sort());
  });

  it('a null/absent parent degrades to no carry-forward (fresh content only, never throws)', async () => {
    mAppendRetry.mockImplementation(async (build: (p: null) => { content: Record<string, unknown> } | null) => {
      const built = build(null);
      if (built) writtenBuilds.push(built as { content: Record<string, unknown> });
      return { version: 1, wrote: true };
    });
    const ctx = makeRunContext();
    await brief(ctx, makeArgs());
    const captured = writtenBuilds[0]!.content;
    for (const { key } of PERSISTENT_LEARNINGS_KEYS) expect(key in captured).toBe(false);
    expect(Object.keys(captured).sort()).toEqual([...FRESH_BUILT_KEYS].sort());
  });
});

// Id stamping + the regen-dedup filter (dropAdopted), exercised both as a pure unit and through the
// real brief() call site (render vs write use INDEPENDENT adoptedStrategy sources — see brief.ts's comments
// at both call sites for the documented rationale).
describe('brief() — strategy id stamping', () => {
  it('stamps a deterministic R- id onto every fresh Analyst rec (never present on the raw agent output)', async () => {
    mRunAgent.mockResolvedValue({ analystNote: 'x', strategyRecs: [{ recommendation: 'Scale dirty-crm hooks', supportingData: 'data' }] });
    const ctx = makeRunContext();
    const mb = await brief(ctx, makeArgs());
    expect(mb.needsSignOff.strategyChanges).toEqual([{ id: strategyId('R', 'Scale dirty-crm hooks'), recommendation: 'Scale dirty-crm hooks', supportingData: 'data' }]);
  });

  it('two DIFFERENT recs mint two DIFFERENT ids (no accidental collision in the render)', async () => {
    mRunAgent.mockResolvedValue({
      analystNote: 'x',
      strategyRecs: [
        { recommendation: 'Scale dirty-crm hooks', supportingData: 'a' },
        { recommendation: 'Retire the signal-loss hook', supportingData: 'b' },
      ],
    });
    const mb = await brief(makeRunContext(), makeArgs());
    const ids = mb.needsSignOff.strategyChanges.map((s) => s.id);
    expect(new Set(ids).size).toBe(2);
  });

  it('a model-supplied `id` can never clobber the stamped deterministic id (spread order)', async () => {
    // Today's loose zod schema strips unknown keys, so a model `id` shouldn't survive parsing — but the
    // stamping site must not RELY on that: the stamped id goes LAST in the spread and always wins.
    mRunAgent.mockResolvedValue({ analystNote: 'x', strategyRecs: [{ id: 'R-EVIL01', recommendation: 'Scale dirty-crm hooks', supportingData: 'a' }] });
    const mb = await brief(makeRunContext(), makeArgs());
    expect(mb.needsSignOff.strategyChanges[0]!.id).toBe(strategyId('R', 'Scale dirty-crm hooks'));
    expect(mb.needsSignOff.strategyChanges[0]!.id).not.toBe('R-EVIL01');
  });
});

describe('dropAdopted — pure regen-dedup filter (unit)', () => {
  const recs: StrategyRec[] = [
    { id: 'R-aaaaaa', recommendation: 'Scale dirty-crm hooks', supportingData: 'a' },
    { id: 'R-bbbbbb', recommendation: 'Retire the signal-loss hook', supportingData: 'b' },
  ];

  it('drops a rec whose id is present in the adopted list', () => {
    expect(dropAdopted(recs, [{ id: 'R-aaaaaa' }])).toEqual([recs[1]]);
  });

  it('keeps every rec when nothing is adopted (empty array)', () => {
    expect(dropAdopted(recs, [])).toEqual(recs);
  });

  it('keeps every rec when adopted is not an array (undefined / null / a corrupt primitive) — never throws', () => {
    expect(dropAdopted(recs, undefined)).toEqual(recs);
    expect(dropAdopted(recs, null)).toEqual(recs);
    expect(dropAdopted(recs, 'corrupt')).toEqual(recs);
    expect(dropAdopted(recs, 42)).toEqual(recs);
  });

  it('ignores adopted entries with no string id (defensive — never throws, never drops on a bad shape)', () => {
    expect(dropAdopted(recs, [{ notAnId: 'x' }, { id: 42 }, null, 'garbage'])).toEqual(recs);
  });

  it('drops ALL recs when every id is adopted', () => {
    expect(dropAdopted(recs, [{ id: 'R-aaaaaa' }, { id: 'R-bbbbbb' }])).toEqual([]);
  });

  it('an unrelated adopted id (never matching any current rec) drops nothing', () => {
    expect(dropAdopted(recs, [{ id: 'R-zzzzzz' }])).toEqual(recs);
  });
});

describe('brief() — regen-dedup: render and write filter from INDEPENDENT adoptedStrategy sources', () => {
  const scaleDirtyCrmRec = { recommendation: 'Scale dirty-crm hooks', supportingData: 'dirty-crm converts well' };
  const retireSignalLossRec = { recommendation: 'Retire the signal-loss hook', supportingData: 'signal-loss underperforms' };
  const scaleDirtyCrmId = strategyId('R', scaleDirtyCrmRec.recommendation);
  const retireSignalLossId = strategyId('R', retireSignalLossRec.recommendation);

  it('an ADOPTED rec disappears from the RENDER (via run-start ctx.learnings) even when the CAS write-time parent disagrees', async () => {
    mRunAgent.mockResolvedValue({ analystNote: 'note', strategyRecs: [scaleDirtyCrmRec, retireSignalLossRec] });

    // Run-start snapshot: only "Scale dirty-crm hooks" is adopted as of intake time.
    const ctx = makeRunContext({ learnings: { version: 5, content: { adoptedStrategy: [{ id: scaleDirtyCrmId }] } } });

    // CAS parent at write time is a DIFFERENT snapshot — only "Retire the signal-loss hook" is adopted there
    // (simulating a gesture landing between intake and this append) — proves the write path consults its
    // OWN freshest parent, never the run-start ctx.learnings the render used.
    const writeTimeParent = { version: 9, content: { adoptedStrategy: [{ id: retireSignalLossId }] } };
    mAppendRetry.mockImplementation(async (build: (p: typeof writeTimeParent) => { content: Record<string, unknown> } | null) => {
      const built = build(writeTimeParent);
      if (built) writtenBuilds.push(built as { content: Record<string, unknown> });
      return { version: writeTimeParent.version + 1, wrote: true };
    });

    const mb = await brief(ctx, makeArgs());

    // RENDER (ctx.learnings-sourced): "Scale dirty-crm hooks" is adopted → dropped; the other rec still shows,
    // with its [R-xxxxxx] id and the adopt affordance line.
    const renderedRecs = mb.needsSignOff.strategyChanges.map((s) => s.recommendation);
    expect(renderedRecs).not.toContain(scaleDirtyCrmRec.recommendation);
    expect(renderedRecs).toContain(retireSignalLossRec.recommendation);
    expect(mb.markdown).not.toContain(scaleDirtyCrmRec.recommendation);
    expect(mb.markdown).toContain(`[${retireSignalLossId}]`);
    expect(mb.markdown).toContain('To adopt: comment `adopt R-xxxxxx`');

    // WRITE (CAS-parent-sourced): "Retire the signal-loss hook" is adopted per the FRESHEST parent → dropped;
    // "Scale dirty-crm hooks" persists (it is NOT adopted per that parent, even though the render just dropped it).
    const written = writtenBuilds[0]!.content.pendingStrategyRecs as Array<{ recommendation: string }>;
    const writtenTexts = written.map((r) => r.recommendation);
    expect(writtenTexts).not.toContain(retireSignalLossRec.recommendation);
    expect(writtenTexts).toContain(scaleDirtyCrmRec.recommendation);
  });

  it('an UNadopted rec (id only in unadoptedIds, absent from adoptedStrategy) RESURFACES on both render and write', async () => {
    const rec = { recommendation: 'Try a new hook for CPG', supportingData: 'thin sample so far' };
    const recId = strategyId('R', rec.recommendation);
    mRunAgent.mockResolvedValue({ analystNote: 'note', strategyRecs: [rec] });

    const learningsSnapshot = { version: 2, content: { adoptedStrategy: [] as unknown[], unadoptedIds: [recId] } };
    const ctx = makeRunContext({ learnings: learningsSnapshot });
    mAppendRetry.mockImplementation(async (build: (p: typeof learningsSnapshot) => { content: Record<string, unknown> } | null) => {
      const built = build(learningsSnapshot);
      if (built) writtenBuilds.push(built as { content: Record<string, unknown> });
      return { version: learningsSnapshot.version + 1, wrote: true };
    });

    const mb = await brief(ctx, makeArgs());

    expect(mb.needsSignOff.strategyChanges.map((s) => s.recommendation)).toContain(rec.recommendation);
    const written = writtenBuilds[0]!.content.pendingStrategyRecs as Array<{ recommendation: string }>;
    expect(written.map((r) => r.recommendation)).toContain(rec.recommendation);
  });

  it('the Analyst input carries a top-level `adoptedStrategy` field (from ctx.learnings.content.adoptedStrategy)', async () => {
    mRunAgent.mockResolvedValue({ analystNote: 'note', strategyRecs: [] });
    const ctx = makeRunContext({ learnings: { version: 1, content: { adoptedStrategy: [{ id: scaleDirtyCrmId }] } } });
    await brief(ctx, makeArgs());
    const analystCall = mRunAgent.mock.calls.find((c) => (c[0] as { agent?: string })?.agent === 'analyst')!;
    const input = JSON.parse((analystCall[0] as { input: string }).input);
    expect(input.adoptedStrategy).toEqual([{ id: scaleDirtyCrmId }]);
  });
});

// GTM_PM_REVIEW_QUEUE — brief() reads the 'PM Review' queue via the SAME coordinator.listPmReviewCards path
// requests.ts's processPmReviewQueue uses (pmReviewQueueStats), only when the flag is on.
describe('brief() — GTM_PM_REVIEW_QUEUE line', () => {
  it('flag OFF (default): listPmReviewCards is never called; the brief renders 0/0', async () => {
    const listPmReviewCards = vi.fn().mockResolvedValue([{ id: 'x' }]); // would return non-empty if ever called
    const args = makeArgs({ coordinator: { ensureTitledTicket: vi.fn().mockResolvedValue('T-1'), listPmReviewCards } as unknown as Coordinator });
    const mb = await brief(makeRunContext(), args);
    expect(listPmReviewCards).not.toHaveBeenCalled();
    expect(mb.needsSignOff.pmReviewQueueCount).toBe(0);
    expect(mb.needsSignOff.pmReviewQueueUnanswered).toBe(0);
    expect(mb.markdown).not.toContain('PM Review queue');
  });

  it('flag ON: reads listPmReviewCards and renders the total/unanswered split', async () => {
    const cards = [
      { id: 'a', identifier: 'GTM-1', title: 't', body: '', stateName: 'PM Review', priority: 2, labels: [], comments: [{ body: 'please check', createdAt: '2026-01-01T00:00:00Z', userName: 'Sam' }] },
      { id: 'b', identifier: 'GTM-2', title: 't', body: '', stateName: 'PM Review', priority: 2, labels: [], comments: [] },
    ];
    const listPmReviewCards = vi.fn().mockResolvedValue(cards);
    const args = makeArgs({ coordinator: { ensureTitledTicket: vi.fn().mockResolvedValue('T-1'), listPmReviewCards } as unknown as Coordinator });
    const ctx = makeRunContext({ config: { ...makeRunContext().config, pmReviewQueueEnabled: true } });
    const mb = await brief(ctx, args);
    expect(listPmReviewCards).toHaveBeenCalledOnce();
    expect(mb.needsSignOff.pmReviewQueueCount).toBe(2);
    expect(mb.needsSignOff.pmReviewQueueUnanswered).toBe(1);
    expect(mb.markdown).toContain('PM Review queue: 2 card(s)');
    expect(mb.markdown).toMatch(/1 with an unanswered operator comment/i);
  });

  it('flag ON but the read fails: degrades to 0/0 with a gap, never blocks the brief', async () => {
    const listPmReviewCards = vi.fn().mockRejectedValue(new Error('linear down'));
    const args = makeArgs({ coordinator: { ensureTitledTicket: vi.fn().mockResolvedValue('T-1'), listPmReviewCards } as unknown as Coordinator });
    const ctx = makeRunContext({ config: { ...makeRunContext().config, pmReviewQueueEnabled: true } });
    const mb = await brief(ctx, args);
    expect(mb.needsSignOff.pmReviewQueueCount).toBe(0);
    expect(mb.markdown).toContain('PM Review queue read failed');
  });
});
