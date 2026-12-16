// Live entrypoint — runs the pipeline (distinct from index.ts, the inert self-check).
//
// Wired to the scheduled cron jobs (render.yaml) and the Linear run-now webhook (webhook.ts → linear_run_now).
// Usage: `npm run run` (cron) · `npm run run -- --linear` · `npm run run -- --endpoint`.
//
// SAFETY: defaults to Phase A dry-run (config). assertAgentAuth() runs first inside
// runPipeline and refuses to start unless the GTM_AUTH_MODE credentials are valid.

import 'dotenv/config'; // load .env locally (no-op in production where the host injects env)
import { loadConfig } from './config';
import { runPipeline, type PipelineOptions } from './orchestrator/pipeline';
import { isFullRunAllowed } from './schedule';

function triggerFromArgv(): PipelineOptions['triggerSource'] {
  if (process.argv.includes('--linear')) return 'linear_run_now';
  if (process.argv.includes('--endpoint')) return 'endpoint';
  return 'cron';
}

async function main(): Promise<void> {
  const config = loadConfig();
  const trigger = triggerFromArgv();
  const reconcileOnly = process.argv.includes('--reconcile-only');
  // Gate ONLY the full nightly to weekdays; a weekend cron must pass --reconcile-only (board pickup only),
  // which is exempt. So a misconfigured full cron firing on a weekend self-skips rather than sourcing.
  if (trigger === 'cron' && !reconcileOnly && !isFullRunAllowed(config.timezone)) {
    const weekday = new Intl.DateTimeFormat('en-US', { timeZone: config.timezone, weekday: 'long' }).format(new Date());
    console.error(`Full nightly skipped — ${weekday} (${config.timezone}). New leads + reports run Mon–Fri; weekends are reconcile-only.`);
    return;
  }
  const brief = await runPipeline(config, { triggerSource: trigger, reconcileOnly });
  console.log('\n' + brief.markdown + '\n');
}

main().catch((e) => {
  console.error('Run failed:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
