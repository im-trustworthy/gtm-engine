// The consolidation PROPOSAL pass (calibration lane). The invariants:
//   1. Flag off ⇒ the calibration lane is unaffected (no learnings read, no Analyst call,
//      no markdown line).
//   2. Code re-validates the Analyst's citations — unknown keys dropped, a merge keeps ≥2 valid
//      citations or dies, a retire cited by a kept merge is deduped out. Never trust model bookkeeping.
//   3. `pendingConsolidation` is REPLACE-not-append (each pass supersedes the last proposal wholesale).
//   4. The id is the deterministic strategyId scheme over the canonical (sorted) body.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../agents/run-agent', () => ({ runAgent: vi.fn() }));
vi.mock('../agents/tool-allowlist', () => ({
  wiringFor: vi.fn(() => ({ tools: [], allowedToolNames: [], disallowedToolNames: [] })),
}));
vi.mock('../integrations/supabase', () => ({
  getActiveLearnings: vi.fn().mockResolvedValue(null),
  appendLearningsWithRetry: vi.fn(),
  getRecentDraftEdits: vi.fn().mockResolvedValue([]),
  appendPlaybook: vi.fn().mockResolvedValue(undefined),
  getMaxPlaybookVersion: vi.fn().mockResolvedValue(0),
  approvePlaybookVersion: vi.fn().mockResolvedValue({ activated: false }),
}));
vi.mock('../integrations/linear', () => ({ findIssueByTitle: vi.fn().mockResolvedValue(null) }));
vi.mock('../guardrails/index', () => ({ assertAgentAuth: vi.fn() }));

import { proposeConsolidation, runCalibration } from './calibration';
import { runAgent } from '../agents/run-agent';
import { getActiveLearnings, appendLearningsWithRetry, getRecentDraftEdits } from '../integrations/supabase';
import { CreditAccountant } from '../agents/credit-accountant';
import { strategyId } from '../pipeline/strategy-id';
import { loadConfig, type Config } from '../config';

const mRunAgent = runAgent as unknown as ReturnType<typeof vi.fn>;
const mGetLearnings = getActiveLearnings as unknown as ReturnType<typeof vi.fn>;
const mAppendRetry = appendLearningsWithRetry as unknown as ReturnType<typeof vi.fn>;
const mRecentEdits = getRecentDraftEdits as unknown as ReturnType<typeof vi.fn>;

let writtenBuilds: Array<{ content: Record<string, unknown>; summary?: string; writtenBy?: string }> = [];
/** Faithful migration-0020 fake (mirrors requests.test.ts): build runs twice on the same parent — purity contract. */
const fakeAppendRetry = async (build: (p: { version: number; content: Record<string, unknown> } | null) => { content: Record<string, unknown>; summary?: string; writtenBy?: string } | null) => {
  const parent = await (getActiveLearnings as unknown as () => Promise<{ version: number; content: Record<string, unknown> } | null>)().catch(() => null);
  const first = build(parent);
  const second = build(parent);
  expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  if (second === null) return { version: parent?.version ?? 0, wrote: false };
  writtenBuilds.push(second);
  return { version: (parent?.version ?? 0) + 1, wrote: true };
};

const config = (over: Partial<Config> = {}): Config => ({ ...loadConfig(), ...over });
const acct = () => new CreditAccountant(null, 0, 0);

const coachingLedger = () => [
  { at: 't1', ticket: 'GTM-10', category: 'qa-fail', agent: 'Drafter', rule: 'no em-dashes in subjects' },
  { at: 't2', ticket: 'GTM-11', category: 'qa-fail', agent: 'Drafter', rule: 'no em-dashes anywhere' },
  { at: 't3', ticket: 'GTM-12', category: 'stale-trigger', agent: 'SDR', rule: 'verify old deals' },
];

beforeEach(() => {
  writtenBuilds = [];
  mRunAgent.mockReset();
  mGetLearnings.mockReset().mockResolvedValue(null);
  mAppendRetry.mockReset().mockImplementation(fakeAppendRetry);
  mRecentEdits.mockReset().mockResolvedValue([]);
});

describe('runCalibration — flag off ⇒ the lane is unaffected', () => {
  it('never reads learnings, never proposes, renders no consolidation line', async () => {
    // The families loop still runs (mock the practice agents to a minimal finding set).
    mRunAgent.mockResolvedValue({ endpoints: [], notes: [], creditsSpent: 0 });
    const summary = await runCalibration(config({ learningsConsolidationEnabled: false }), { dryRun: true });
    expect(mGetLearnings).not.toHaveBeenCalled();
    expect(summary.consolidationNote).toBeNull();
    expect(summary.markdown).not.toContain('Consolidation');
  });
});

describe('proposeConsolidation — skip + validation gates', () => {
  it('fewer than 2 coaching entries: skips WITHOUT an Analyst call (nothing to merge, structurally)', async () => {
    mGetLearnings.mockResolvedValue({ version: 1, content: { operatorCoaching: [coachingLedger()[0]] } });
    const staged = await proposeConsolidation(config(), acct(), []);
    expect(mRunAgent).not.toHaveBeenCalled();
    expect(staged?.note).toContain('skipped');
    expect(writtenBuilds).toHaveLength(0); // nothing staged
  });

  it('re-validates citations: unknown keys dropped, a merge below 2 valid citations dies, a retire inside a kept merge dedupes out', async () => {
    mGetLearnings.mockResolvedValue({ version: 1, content: { operatorCoaching: coachingLedger() } });
    mRunAgent.mockResolvedValue({
      merges: [
        { replaces: ['GTM-10|qa-fail', 'GTM-11|qa-fail', 'GHOST-1|nope'], rule: 'never use em-dashes', rootCause: 'style' }, // ghost dropped, 2 valid remain → kept
        { replaces: ['GTM-12|stale-trigger', 'GHOST-2|nope'], rule: 'over-eager merge', rootCause: 'x' }, // 1 valid → DIES
      ],
      retires: ['GTM-10|qa-fail', 'GTM-12|stale-trigger', 'GHOST-3|nope'], // first is in the kept merge → deduped; ghost dropped
      rationale: 'dupes',
    });

    const staged = await proposeConsolidation(config(), acct(), []);

    expect(staged?.merges).toEqual([{ replaces: ['GTM-10|qa-fail', 'GTM-11|qa-fail'], rule: 'never use em-dashes', rootCause: 'style' }]);
    expect(staged?.retires).toEqual(['GTM-12|stale-trigger']);
    // Staged under pendingConsolidation with the deterministic id.
    expect(writtenBuilds).toHaveLength(1);
    const pending = writtenBuilds[0]!.content.pendingConsolidation as Record<string, unknown>;
    const expectedId = strategyId(
      'CONS',
      JSON.stringify({ merges: [{ replaces: ['GTM-10|qa-fail', 'GTM-11|qa-fail'], rule: 'never use em-dashes' }], retires: ['GTM-12|stale-trigger'] }),
    );
    expect(pending.id).toBe(expectedId);
    expect(staged?.id).toBe(expectedId);
    expect(staged?.note).toContain(`adopt ${expectedId}`); // the affordance rides the summary line
  });

  it('an empty post-validation proposal stages NOTHING (conservative = correct)', async () => {
    mGetLearnings.mockResolvedValue({ version: 1, content: { operatorCoaching: coachingLedger() } });
    mRunAgent.mockResolvedValue({ merges: [{ replaces: ['GHOST-1|x', 'GHOST-2|y'], rule: 'g' }], retires: ['GHOST-3|z'], rationale: 'r' });
    const staged = await proposeConsolidation(config(), acct(), []);
    expect(staged?.id).toBe('');
    expect(staged?.note).toContain('nothing consolidatable');
    expect(writtenBuilds).toHaveLength(0);
  });

  it('REPLACE-not-append: a prior pendingConsolidation is superseded wholesale, and the rest of the content is carried', async () => {
    mGetLearnings.mockResolvedValue({
      version: 5,
      content: {
        operatorCoaching: coachingLedger(),
        pendingConsolidation: { id: 'CONS-old000', merges: [], retires: ['GTM-12|stale-trigger'] },
        adoptedStrategy: [{ id: 'R-keepme' }],
      },
    });
    mRunAgent.mockResolvedValue({ merges: [{ replaces: ['GTM-10|qa-fail', 'GTM-11|qa-fail'], rule: 'never use em-dashes' }], retires: [], rationale: 'r' });

    await proposeConsolidation(config(), acct(), []);

    const content = writtenBuilds[0]!.content;
    const pending = content.pendingConsolidation as Record<string, unknown>;
    expect(pending.id).not.toBe('CONS-old000'); // replaced, not appended-beside
    expect(Array.isArray(pending.merges) && (pending.merges as unknown[]).length).toBe(1);
    expect(content.adoptedStrategy).toEqual([{ id: 'R-keepme' }]); // the rest of the parent content is carried
  });
});
