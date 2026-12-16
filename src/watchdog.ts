// Failure-alert watchdog — out-of-band sweep (entrypoint, distinct from run.ts/index.ts).
//
// A silent failure that skips the morning brief is the worst outcome. A hard death
// (OOM/SIGKILL/host crash) leaves run_state.status='running' + completed_at NULL and can't
// self-report, so the alert MUST run out-of-band. This sweeps for runs that started before today's
// deliverBy (GTM_DELIVER_BY, e.g. 09:00 in the operator timezone) and never completed, and raises ONE
// Linear alert per dead run (idempotent by title → no spam on re-runs). Linear is the only wired alert channel.
//
// DEPLOYMENT: wired as the gtm-watchdog cron (~30 min after deliverBy) in render.yaml. Runnable
// manually too: `npm run watchdog`.
//
// SAFETY: assertAgentAuth() refuses to run unless the GTM_AUTH_MODE credentials are valid.

import 'dotenv/config';
import { loadConfig, type Config } from './config';
import { assertAgentAuth } from './guardrails/index';
import { findStaleOpenRuns } from './integrations/supabase';
import { Coordinator } from './orchestrator/coordinator';
import { errMsg } from './pipeline/util';

/** The UTC instant of today's HH:MM wall-clock time in the given IANA timezone (DST-aware). */
export function deliverByInstant(now: Date, timeZone: string, deliverBy: string): Date {
  const [hh, mm] = deliverBy.split(':').map((n) => parseInt(n, 10));
  const partsIn = (d: Date, tz: string): Record<string, string> =>
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(d)
      .reduce<Record<string, string>>((acc, p) => ((acc[p.type] = p.value), acc), {});

  const n = (o: Record<string, string>, k: string): number => Number(o[k] ?? '0');

  // Today's calendar date in the target tz, combined with the desired wall-clock HH:MM.
  const today = partsIn(now, timeZone);
  const guessUTC = Date.UTC(n(today, 'year'), n(today, 'month') - 1, n(today, 'day'), hh || 0, mm || 0, 0);
  // The tz's offset at that wall time = (how that instant reads in the tz) − the UTC guess.
  const probe = partsIn(new Date(guessUTC), timeZone);
  const probeAsUTC = Date.UTC(n(probe, 'year'), n(probe, 'month') - 1, n(probe, 'day'), n(probe, 'hour'), n(probe, 'minute'), n(probe, 'second'));
  return new Date(guessUTC - (probeAsUTC - guessUTC));
}

/**
 * Returns the process exit code: 0 if there's nothing to alert OR every dead run was alerted; 1 if
 * dead runs were found but the alert channel (Linear) failed/unconfigured — so the cron itself goes
 * red as a backup signal when we couldn't otherwise surface the death.
 */
export async function runWatchdog(config: Config, now: Date = new Date()): Promise<number> {
  assertAgentAuth();
  const threshold = deliverByInstant(now, config.timezone, config.deliverBy);
  const stale = await findStaleOpenRuns(threshold.toISOString());

  if (stale.length === 0) {
    process.stderr.write(`✓ watchdog: all runs completed before ${config.deliverBy} ${config.timezone} (cutoff ${threshold.toISOString()})\n`);
    return 0;
  }

  process.stderr.write(`⚠ watchdog: ${stale.length} run(s) did not complete before the brief cutoff\n`);
  const coordinator = new Coordinator(config);
  await coordinator.init();

  let alertFailures = 0;
  for (const r of stale) {
    const title = `⚠ GTM Engine run did not complete before brief — ${r.idempotencyKey}`;
    const body =
      `A nightly run (idempotency \`${r.idempotencyKey}\`) started **${r.startedAt}** is still \`${r.status}\` ` +
      `with no completion by ${config.deliverBy} ${config.timezone} — it likely died before the morning brief.\n\n` +
      `**run_state id:** ${r.id}\n**gaps recorded so far:**\n${r.gaps || '—'}`;
    const ticketId = await coordinator.ensureTitledTicket(title, body);
    if (ticketId) {
      process.stderr.write(`   ↳ alerted (ticket ${ticketId}) for run ${r.idempotencyKey}\n`);
    } else {
      alertFailures++;
      process.stderr.write(`   ↳ COULD NOT alert via Linear for run ${r.idempotencyKey} (not configured / failed)\n`);
    }
  }
  for (const g of coordinator.gaps) process.stderr.write(`   · ${g.phase}: ${g.message}\n`);

  return alertFailures > 0 ? 1 : 0;
}

async function main(): Promise<void> {
  const config = loadConfig();
  process.exitCode = await runWatchdog(config);
}

main().catch((e) => {
  console.error('Watchdog failed:', errMsg(e));
  process.exitCode = 1;
});
