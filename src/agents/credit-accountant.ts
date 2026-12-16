// Run-scoped Apollo credit budget enforcer.
//
// Agents may use any useful Apollo endpoint, bounded by
// two ceilings — a per-RUN budget (caps one run from draining the plan) and a rolling calendar-MONTH cap
// (the real backstop = the monthly plan). The credit-costing in-process tools (src/agents/tools.ts) call
// reserve() before hitting Apollo and confirm()/release() after; this object meters spend against both
// ceilings and writes the apollo_credit_ledger (0006). FAIL-CLOSED: if the month-to-date read fails it
// treats the month as exhausted (refuse credit tools, fall back to free People Search) rather than
// silently uncapping spend. Send/sequence endpoints are never reachable here (guardrail, run-agent.ts).

import { recordCreditSpend, getMonthlyCreditsSpent } from '../integrations/supabase';

export interface CreditCheck {
  allowed: boolean;
  reason?: string;
  /** Remaining per-run budget AFTER this check (informational, for the agent's fallback decision). */
  remainingRun: number;
  /** Remaining calendar-month budget AFTER this check. */
  remainingMonth: number;
}

export class CreditAccountant {
  private runSpent = 0;
  private inflight = 0; // reserved-but-not-yet-confirmed credits (this run)
  private unpersisted = 0; // confirmed spend whose ledger write FAILED — invisible to getMonthlyCreditsSpent()
  private serial: Promise<unknown> = Promise.resolve(); // serialize reserve() so two agents can't both pass
  private gaps: string[] = [];

  constructor(
    private readonly runId: string | null,
    private readonly runBudget: number,
    private readonly monthlyBudget: number,
  ) {}

  /**
   * Atomically check both ceilings and RESERVE `cost` if allowed. Serialized against concurrent agents
   * (e.g. two SDR segments) so two callers can't both pass a check that only one budget slot permits.
   *
   * The monthly check re-reads the month-to-date ledger sum on EVERY reserve (a cheap server-side
   * aggregate) rather than caching once — so it includes confirmed spend from THIS run AND any other
   * concurrent run, making the monthly cap bind across runs.
   *
   * Known cross-process race (low severity, accepted): `serial` and `inflight` are per-PROCESS, and the
   * monthly read only sees CONFIRMED ledger rows, so two processes that overlap can both pass the same
   * baseline before either writes. Worst-case overspend is bounded by ~one extra per-run budget per
   * concurrent process (with the defaults, 200 cr = 8% of the 2500 monthly cap): a cost overrun, never a
   * correctness or safety breach. In practice the credit-spending scheduled jobs are staggered, so the
   * only real concurrency source is the on-demand webhook firing during a scheduled run, which is
   * occasional and operator-driven. A full fix would be a two-phase reserved/confirmed ledger RPC that
   * admits and reserves atomically, plus a sweep that expires stale reservations. It is not built because
   * its own failure mode (stranded reservations exhausting the cap) is worse than this race if the sweep
   * is wrong; it becomes worth it only if the webhook turns into a routine concurrency source or the
   * monthly cap starts to bind.
   *
   * FAIL-CLOSED: if the read throws, this reservation is refused (we never uncap on a DB error).
   */
  async reserve(cost: number): Promise<CreditCheck> {
    const next = this.serial.then(async (): Promise<CreditCheck> => {
      let monthToDate: number;
      try {
        monthToDate = await getMonthlyCreditsSpent();
      } catch (e) {
        this.gaps.push(`credit ledger read failed — refusing (fail-closed): ${e instanceof Error ? e.message : String(e)}`);
        return { allowed: false, reason: 'credit ledger unavailable (fail-closed)', remainingRun: 0, remainingMonth: 0 };
      }
      // monthToDate already includes THIS run's confirmed (ledger-written) spend; inflight covers this
      // run's reserved-but-unconfirmed. `unpersisted` covers confirmed spend whose ledger write FAILED —
      // it's invisible to getMonthlyCreditsSpent() (which sums the ledger), so without it every dropped
      // write would silently loosen the monthly cap for the rest of the run. runSpent is tracked
      // separately only for the per-run ceiling.
      const monthCommitted = monthToDate + this.inflight + this.unpersisted;
      const remainingRun = this.runBudget - (this.runSpent + this.inflight);
      const remainingMonth = this.monthlyBudget - monthCommitted;
      if (monthCommitted + cost > this.monthlyBudget) {
        return { allowed: false, reason: `monthly cap ${this.monthlyBudget} reached`, remainingRun, remainingMonth };
      }
      if (this.runSpent + this.inflight + cost > this.runBudget) {
        return { allowed: false, reason: `per-run budget ${this.runBudget} reached`, remainingRun, remainingMonth };
      }
      this.inflight += cost;
      return { allowed: true, remainingRun: remainingRun - cost, remainingMonth: remainingMonth - cost };
    });
    this.serial = next.catch(() => undefined); // keep the chain alive regardless of outcome
    return next;
  }

  /** Confirm a reserved spend after Apollo succeeded: move inflight → spent, write the ledger. Never throws.
   *  Retries the ledger write once — a lost row would loosen the next run's monthly baseline (it sums the
   *  ledger), so we try hard to persist it and surface a gap (and run_state.credits_spent) if it still fails.
   *  On a confirmed-but-unpersisted spend we ALSO carry it in `unpersisted` so reserve()'s monthly cap
   *  stays bound for the rest of THIS run (getMonthlyCreditsSpent sums the ledger, which now misses the
   *  row) — fail-closed-on-spend without aborting the run over a single transient write failure. */
  async confirm(cost: number, endpoint: string): Promise<void> {
    this.inflight = Math.max(0, this.inflight - cost);
    this.runSpent += cost;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await recordCreditSpend({ runId: this.runId, endpoint, credits: cost });
        return;
      } catch (e) {
        if (attempt === 2) {
          this.unpersisted += cost; // keep the monthly cap honest within this run despite the lost ledger row
          this.gaps.push(`credit ledger write failed for ${endpoint} (${cost}cr) after retry — counting it against the in-run monthly cap: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
  }

  /** Release a reservation when the Apollo call FAILED (no credit was consumed). */
  release(cost: number): void {
    this.inflight = Math.max(0, this.inflight - cost);
  }

  /** Total credits confirmed-spent this run (folded into run_state.credits_spent). */
  get spentThisRun(): number {
    return this.runSpent;
  }

  /** Drain accumulated ledger gaps so the pipeline can fold them into the run log / brief. */
  takeGaps(): string[] {
    const g = this.gaps;
    this.gaps = [];
    return g;
  }
}
