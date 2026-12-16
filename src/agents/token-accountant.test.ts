// TokenAccountant — accumulates per-agent SDK usage by phase + agent + grand total (control-room metrics).

import { describe, it, expect } from 'vitest';
import { TokenAccountant } from './token-accountant';
import type { AgentUsage } from './run-agent';

const u = (i: number, o: number, cc = 0, cr = 0): AgentUsage => ({ inputTokens: i, outputTokens: o, cacheCreationTokens: cc, cacheReadTokens: cr });

describe('TokenAccountant', () => {
  it('accumulates totals across calls; total = input + output + cache-creation (cache reads tracked apart)', () => {
    const t = new TokenAccountant();
    t.record('source', 'sdr', u(100, 50, 10, 1000));
    t.record('source', 'sdr', u(200, 60, 0, 500));
    const tot = t.totals();
    expect(tot.inputTokens).toBe(300);
    expect(tot.outputTokens).toBe(110);
    expect(tot.cacheCreationTokens).toBe(10);
    expect(tot.cacheReadTokens).toBe(1500);
    expect(tot.totalTokens).toBe(300 + 110 + 10); // cache READS excluded from the headline
    expect(tot.calls).toBe(2);
  });

  it('breaks down by phase and by agent', () => {
    const t = new TokenAccountant();
    t.record('source', 'sdr', u(100, 10));
    t.record('qualify', 'ae', u(40, 5));
    t.record('draft', 'drafter', u(70, 20));
    const m = t.toMetrics();
    expect(m.byPhase.source!.totalTokens).toBe(110);
    expect(m.byPhase.qualify!.totalTokens).toBe(45);
    expect(m.byAgent.drafter!.totalTokens).toBe(90);
    expect(m.byAgent.sdr!.calls).toBe(1);
    expect(m.totals.totalTokens).toBe(110 + 45 + 90);
  });

  it('sink() returns a callback that records under the bound phase + agent', () => {
    const t = new TokenAccountant();
    const record = t.sink('qa', 'qa');
    record(u(12, 3));
    record(u(8, 2));
    const m = t.toMetrics();
    expect(m.byPhase.qa!.calls).toBe(2);
    expect(m.byPhase.qa!.totalTokens).toBe(25);
    expect(m.byAgent.qa!.inputTokens).toBe(20);
  });
});
