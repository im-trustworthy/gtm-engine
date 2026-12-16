// On-demand entrypoint for the approval-signal reader (interaction layer).
//
// The operator approves/holds prospects on their Linear tickets throughout the day; this command
// reads those gestures and normalizes them into the CRM + board. Run it on demand:
//   `npm run approvals`
// or on a schedule (the gtm-approvals cron in render.yaml).
//
// SAFETY: Phase-A-safe — records approvals only, never sends. Reads/writes Linear + Supabase only.

import 'dotenv/config'; // load .env locally (no-op in production where the host injects env)
import { loadConfig } from './config';
import { processApprovals } from './orchestrator/approvals';

async function main(): Promise<void> {
  const config = loadConfig();
  const summary = await processApprovals(config);
  console.log('\n' + summary.markdown + '\n');
}

main().catch((e) => {
  console.error('GTM Engine approvals failed:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
