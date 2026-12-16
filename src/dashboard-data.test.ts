// buildDashboardData — newest-first rows → KPI snapshot + oldest→newest chart series (control-room dashboard).

import { describe, it, expect } from 'vitest';
import { buildDashboardData } from './dashboard-data';
import type { RunMetricRow } from './integrations/supabase';

const row = (o: Partial<RunMetricRow>): RunMetricRow => ({
  runId: 'r', runDate: '2026-06-29', triggerSource: 'cron', phase: 'C',
  startedAt: '2026-06-29T16:45:00.000Z', finishedAt: '2026-06-29T17:41:00.000Z', durationS: 3360,
  tokensInput: 0, tokensOutput: 0, tokensCacheCreation: 0, tokensCacheRead: 0, tokensTotal: 0, agentCalls: 0,
  tokensByPhase: {}, tokensByAgent: {}, qualifiedTotal: 0, qualifiedByTier: {}, apolloCredits: 0, gapsCount: 0,
  ...o,
});

describe('buildDashboardData', () => {
  it('empty input → runCount 0, latest null, empty series (no crash)', () => {
    const d = buildDashboardData([]);
    expect(d.runCount).toBe(0);
    expect(d.latest).toBeNull();
    expect(d.series.labels).toEqual([]);
    expect(d.series.latestTokensByPhase).toEqual([]);
  });

  it('KPIs come from the newest row (rows are newest-first)', () => {
    const d = buildDashboardData([
      row({ startedAt: '2026-06-29T16:45:00.000Z', tokensTotal: 8_400_000, qualifiedTotal: 34, agentCalls: 120 }),
      row({ startedAt: '2026-06-28T06:00:00.000Z', tokensTotal: 3_000_000, qualifiedTotal: 16 }),
    ]);
    expect(d.runCount).toBe(2);
    expect(d.latest!.tokensTotal).toBe(8_400_000);
    expect(d.latest!.qualifiedTotal).toBe(34);
    expect(d.latest!.agentCalls).toBe(120);
  });

  it('series are oldest→newest with compact labels', () => {
    const d = buildDashboardData([
      row({ startedAt: '2026-06-29T16:45:00.000Z', tokensTotal: 8 }),
      row({ startedAt: '2026-06-28T06:00:00.000Z', tokensTotal: 3 }),
    ]);
    expect(d.series.tokensTotal).toEqual([3, 8]); // reversed to oldest→newest
    expect(d.series.labels).toEqual(['06-28 06:00', '06-29 16:45']);
  });

  it('stacks qualified by tier per run, oldest→newest, defaulting missing tiers to 0', () => {
    const d = buildDashboardData([
      row({ startedAt: '2026-06-29T16:45:00.000Z', qualifiedByTier: { A: 5, B: 29 } }),
      row({ startedAt: '2026-06-28T06:00:00.000Z', qualifiedByTier: { A: 3, B: 13 } }),
    ]);
    expect(d.series.qualifiedByTier.A).toEqual([3, 5]);
    expect(d.series.qualifiedByTier.B).toEqual([13, 29]);
    expect(d.series.qualifiedByTier.C).toEqual([0, 0]);
  });

  it('latestTokensByPhase reads totalTokens per phase in canonical order, dropping zeros', () => {
    const d = buildDashboardData([
      row({
        tokensByPhase: {
          source: { totalTokens: 100 },
          qualify: { totalTokens: 0 },
          draft: { totalTokens: 250 },
          brief: { totalTokens: 40 },
        },
      }),
    ]);
    expect(d.series.latestTokensByPhase).toEqual([
      { phase: 'source', tokens: 100 },
      { phase: 'draft', tokens: 250 },
      { phase: 'brief', tokens: 40 },
    ]);
  });
});
