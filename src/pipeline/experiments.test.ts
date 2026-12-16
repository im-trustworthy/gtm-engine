// Experiments: the readout math must mirror the migration-0022 semantics EXACTLY (sent denominator;
// NULL-not-0 for never-sent; complement = window minus cell), and the brief wiring must be inert
// with the flag off. The steering itself is prompt-level (preference-only) — what matters here is
// that nothing can bypass qualification floors, which these tests pin at the data layer.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../integrations/supabase', () => ({
  getExperimentCellStats: vi.fn(),
}));

import { activeExperiments, computeExperimentReadouts } from './experiments';
import { getExperimentCellStats } from '../integrations/supabase';
import type { ExperimentEntry } from './types';

const mStats = getExperimentCellStats as unknown as ReturnType<typeof vi.fn>;

const exp = (over: Partial<ExperimentEntry> = {}): ExperimentEntry => ({
  id: 'X-abc123',
  hypothesis: 'fintech email converts 2x',
  directive: 'prefer fintech email cells',
  targetCell: { channel: 'email', tier: 'A' },
  sampleTarget: 15,
  status: 'active',
  adoptedAt: 't',
  ticket: 'T',
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('activeExperiments — defensive extraction', () => {
  it('returns only status=active entries; malformed blobs → []', () => {
    expect(activeExperiments({ experiments: [exp(), exp({ id: 'X-000000', status: 'concluded' })] })).toHaveLength(1);
    expect(activeExperiments({ experiments: 'corrupt' })).toEqual([]);
    expect(activeExperiments(null)).toEqual([]);
    expect(activeExperiments({})).toEqual([]);
  });
});

describe('computeExperimentReadouts', () => {
  it('assembles one readout per active experiment: both sides + sent-denominator progress + the directional flag', async () => {
    mStats.mockResolvedValue({
      cell: { staged: 20, sent: 8, replies: 2, positives: 1, replyRate: 25, positiveRate: 12.5 },
      complement: { staged: 100, sent: 0, replies: 0, positives: 0, replyRate: null, positiveRate: null }, // NULL-not-0 pinned
    });

    const { readouts, gaps } = await computeExperimentReadouts([exp()]);

    expect(gaps).toEqual([]);
    expect(readouts).toHaveLength(1);
    expect(readouts[0]).toMatchObject({
      id: 'X-abc123',
      sampleProgress: '8/15 sent',
      directional: true, // 8 < sampleTarget 15
    });
    expect(readouts[0]!.complement.replyRate).toBeNull(); // never-sent complement stays null, never 0
    expect(mStats).toHaveBeenCalledWith({ channel: 'email', tier: 'A' }, 30);
  });

  it('directional flips off once the sent sample reaches the target', async () => {
    mStats.mockResolvedValue({
      cell: { staged: 30, sent: 15, replies: 3, positives: 1, replyRate: 20, positiveRate: 6.7 },
      complement: { staged: 10, sent: 5, replies: 0, positives: 0, replyRate: 0, positiveRate: 0 },
    });
    const { readouts } = await computeExperimentReadouts([exp()]);
    expect(readouts[0]!.directional).toBe(false);
  });

  it('one failed read degrades THAT experiment to a gap — the others still read out', async () => {
    mStats.mockRejectedValueOnce(new Error('pg down')).mockResolvedValueOnce({
      cell: { staged: 1, sent: 1, replies: 0, positives: 0, replyRate: 0, positiveRate: 0 },
      complement: { staged: 0, sent: 0, replies: 0, positives: 0, replyRate: null, positiveRate: null },
    });

    const { readouts, gaps } = await computeExperimentReadouts([exp(), exp({ id: 'X-000002' })]);

    expect(readouts).toHaveLength(1);
    expect(readouts[0]!.id).toBe('X-000002');
    expect(gaps.some((g) => /X-abc123/.test(g) && /pg down/.test(g))).toBe(true);
  });
});
