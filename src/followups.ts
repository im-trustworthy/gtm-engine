// On-demand entrypoint for the follow-up campaign scheduler (the gtm-followups cron in render.yaml).
//
// Generates the next due follow-up touch for each active sequence, STAGES it (Phase B/C) as a threaded Gmail
// draft, and advances the cadence clock. Run it:
//   `npm run followups`                — all due follow-ups (cap-bound)
//   `npm run followups -- --limit 1`   — stage at most N this run (for a one-at-a-time Phase-B pilot)
//   `npm run followups -- --dry-run`   — rehearse the full Phase-B path against LIVE data, writing NOTHING:
//                                        no Gmail draft, no cap debit, no DB write — prints the staging plan.
// Phase A is a dry-run (stages nothing — validates due-query/state-machine/idempotency). Phase B/C stage.
//
// SAFETY: no autonomous send — staging mints a Gmail DRAFT only; the operator sends by hand. The cadence
// re-anchors on their real send (intake.ts), never on generation, so an unsent follow-up never advances
// the sequence.

import 'dotenv/config'; // load .env locally (no-op in production where the host injects env)
import { loadConfig } from './config';
import { runFollowups } from './orchestrator/followups';

/** Parse `--limit N` from argv (the one-at-a-time staging cap). Undefined when absent/invalid. */
function parseLimit(): number | undefined {
  const i = process.argv.indexOf('--limit');
  if (i < 0) return undefined;
  const n = Number(process.argv[i + 1]);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const summary = await runFollowups(config, { limit: parseLimit(), dryRun: process.argv.includes('--dry-run') });
  console.log('\n' + summary.markdown + '\n');
}

main().catch((e) => {
  console.error('GTM Engine follow-ups failed:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
