// Run-scoped Claude token meter (observability for the GTM Engine control room dashboard).
//
// Every worker-agent invocation (run-agent.ts) reports its cumulative SDK `usage` here via the onUsage
// callback. We tally tokens by pipeline phase AND by agent role, plus a grand total, then persist one
// run_metrics row at end of run (pipeline.ts) so the dashboard can graph token usage per night.
//
// Unlike the CreditAccountant this enforces NOTHING — it only MEASURES (pure in-memory accumulation, no
// network). It counts tokens, not dollars: in `subscription` auth mode there is no per-token bill, and the
// useful denominator is the rolling 5-hour usage window, which the dashboard calibrates empirically from runs.

import type { AgentUsage } from './run-agent';

export interface TokenTotals {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  /** input + output + cache-creation — the headline number. Cache READS are tracked separately (they're
   *  cheap and would otherwise dwarf the real spend). */
  totalTokens: number;
  /** Number of agent invocations that reported usage (a denominator for "tokens per agent call"). */
  calls: number;
}

const zero = (): TokenTotals => ({ inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 0, calls: 0 });

function add(t: TokenTotals, u: AgentUsage): void {
  t.inputTokens += u.inputTokens;
  t.outputTokens += u.outputTokens;
  t.cacheCreationTokens += u.cacheCreationTokens;
  t.cacheReadTokens += u.cacheReadTokens;
  t.totalTokens += u.inputTokens + u.outputTokens + u.cacheCreationTokens;
  t.calls += 1;
}

export class TokenAccountant {
  private overall = zero();
  private byPhase = new Map<string, TokenTotals>();
  private byAgent = new Map<string, TokenTotals>();

  /** Record one agent invocation's cumulative usage under (phase, agent). Synchronous mutation, so the
   *  concurrent per-lead chains (mapPool) can all report without contention (JS is single-threaded). */
  record(phase: string, agent: string, usage: AgentUsage): void {
    add(this.overall, usage);
    const p = this.byPhase.get(phase) ?? zero();
    add(p, usage);
    this.byPhase.set(phase, p);
    const a = this.byAgent.get(agent) ?? zero();
    add(a, usage);
    this.byAgent.set(agent, a);
  }

  /** A bound callback for run-agent's onUsage — used as `onUsage: ctx.tokens.sink('source', 'sdr')`. */
  sink(phase: string, agent: string): (usage: AgentUsage) => void {
    return (usage) => this.record(phase, agent, usage);
  }

  /** Grand totals across every recorded agent call this run. */
  totals(): TokenTotals {
    return { ...this.overall };
  }

  /** A persistence-ready snapshot: grand totals + the per-phase and per-agent breakdowns as plain objects. */
  toMetrics(): { totals: TokenTotals; byPhase: Record<string, TokenTotals>; byAgent: Record<string, TokenTotals> } {
    const obj = (m: Map<string, TokenTotals>): Record<string, TokenTotals> => {
      const o: Record<string, TokenTotals> = {};
      for (const [k, v] of m) o[k] = { ...v };
      return o;
    };
    return { totals: this.totals(), byPhase: obj(this.byPhase), byAgent: obj(this.byAgent) };
  }
}
