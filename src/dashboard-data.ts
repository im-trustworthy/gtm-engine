// Pure transform: run_metrics rows → the shape the local control-room dashboard plots.
//
// Kept separate from the server (dashboard.ts) and the DB read (getRunMetrics) so it's unit-testable with
// no network. Input is newest-first (as getRunMetrics returns); KPIs come from the newest row and the chart
// series are reversed to oldest→newest for left-to-right plotting. Empty-input safe (latest = null).

import type { RunMetricRow } from './integrations/supabase';

const PHASE_ORDER = ['source', 'qualify', 'draft', 'qa', 'review', 'brief', 'recycle'] as const;
const TIERS = ['A', 'B', 'C', 'D'] as const;

export interface DashboardData {
  runCount: number;
  /** KPI snapshot from the most recent run (null when there are no runs yet). */
  latest: null | {
    runDate: string;
    startedAt: string;
    triggerSource: string;
    phase: string;
    tokensTotal: number;
    tokensInput: number;
    tokensOutput: number;
    tokensCacheRead: number;
    agentCalls: number;
    qualifiedTotal: number;
    apolloCredits: number;
    durationS: number;
    gapsCount: number;
  };
  series: {
    /** Per-run labels, oldest→newest. */
    labels: string[];
    tokensTotal: number[];
    durationS: number[];
    qualifiedByTier: Record<(typeof TIERS)[number], number[]>;
    /** Where the LATEST run's tokens went, by phase (zero-phases dropped). */
    latestTokensByPhase: { phase: string; tokens: number }[];
  };
}

/** Read `totalTokens` out of a TokenTotals-shaped value, defaulting to 0 for any malformed entry. */
function totalOf(v: unknown): number {
  if (!v || typeof v !== 'object') return 0;
  const t = (v as { totalTokens?: unknown }).totalTokens;
  return typeof t === 'number' && Number.isFinite(t) ? t : 0;
}

/** A compact per-run label: "MM-DD HH:MM" in UTC from startedAt (falls back to runDate). */
function labelFor(r: RunMetricRow): string {
  const iso = r.startedAt || r.runDate;
  const d = iso.length >= 16 ? `${iso.slice(5, 10)} ${iso.slice(11, 16)}` : iso.slice(0, 10);
  return d;
}

export function buildDashboardData(rowsNewestFirst: RunMetricRow[]): DashboardData {
  const rows = rowsNewestFirst ?? [];
  const oldestFirst = [...rows].reverse();
  const latest = rows[0] ?? null;

  const qualifiedByTier = { A: [] as number[], B: [] as number[], C: [] as number[], D: [] as number[] };
  for (const r of oldestFirst) {
    for (const t of TIERS) qualifiedByTier[t].push(Number(r.qualifiedByTier?.[t] ?? 0));
  }

  const latestTokensByPhase = latest
    ? PHASE_ORDER.map((phase) => ({ phase, tokens: totalOf(latest.tokensByPhase?.[phase]) })).filter((p) => p.tokens > 0)
    : [];

  return {
    runCount: rows.length,
    latest: latest
      ? {
          runDate: latest.runDate,
          startedAt: latest.startedAt,
          triggerSource: latest.triggerSource,
          phase: latest.phase,
          tokensTotal: latest.tokensTotal,
          tokensInput: latest.tokensInput,
          tokensOutput: latest.tokensOutput,
          tokensCacheRead: latest.tokensCacheRead,
          agentCalls: latest.agentCalls,
          qualifiedTotal: latest.qualifiedTotal,
          apolloCredits: latest.apolloCredits,
          durationS: latest.durationS,
          gapsCount: latest.gapsCount,
        }
      : null,
    series: {
      labels: oldestFirst.map(labelFor),
      tokensTotal: oldestFirst.map((r) => r.tokensTotal),
      durationS: oldestFirst.map((r) => r.durationS),
      qualifiedByTier,
      latestTokensByPhase,
    },
  };
}
