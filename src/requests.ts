// On-demand entrypoint for the ad-hoc requests-lane router (interaction layer).
//
// The operator labels a Linear ticket `request` with a plain-English ask; this command has the PM
// classify + route it (research / analysis / draft), posts the result on the ticket, and strips the
// `request` label. A STANDALONE request ticket then closes to 'Done'; a request dropped ON a live lead
// card is left in its lifecycle column. Run on demand (`npm run requests`) or on a schedule (the
// gtm-requests cron in render.yaml).
//
// SAFETY: Phase-A-safe — research/analysis/draft only, never sends. Reads/writes Linear + agent calls.

import 'dotenv/config'; // load .env locally (no-op in production where the host injects env)
import { loadConfig } from './config';
import { processRequests } from './orchestrator/requests';

async function main(): Promise<void> {
  const config = loadConfig();
  const summary = await processRequests(config);
  console.log('\n' + summary.markdown + '\n');
}

main().catch((e) => {
  console.error('Requests failed:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
