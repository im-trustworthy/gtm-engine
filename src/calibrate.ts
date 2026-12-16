// On-demand entrypoint: Apollo calibration (the team's API practice / expertise builder).
//
// Spawns practice agents that exercise each Apollo endpoint with safe queries, observe how it behaves,
// and submit structured findings → a PENDING apollo_playbook version. The operator approves it before it
// is injected into every agent. Run:
//   npm run calibrate                 # live: practice + write a pending playbook version (spends credits)
//   npm run calibrate -- --dry-run    # practice free endpoints only, spend nothing, still write pending
//   npm run calibrate -- --approve N  # approve pending version N → inject it into the team
//
// SAFETY: assertAgentAuth() runs first inside the orchestrator (checks the GTM_AUTH_MODE credentials).
// Spend is bounded by GTM_CALIBRATION_CREDITS (default 60) and the per-run + monthly ceilings. No send path.

import 'dotenv/config';
import { loadConfig } from './config';
import { runCalibration, approveCalibration } from './orchestrator/calibration';

function approveVersionFromArgv(): number | null {
  const i = process.argv.indexOf('--approve');
  if (i === -1) return null;
  const v = Number(process.argv[i + 1]);
  return Number.isInteger(v) && v > 0 ? v : null;
}

// Biweekly cadence (calibrate once every two weeks). The scheduled cron (render.yaml) fires weekly with
// `--scheduled`; this guard runs only on EVEN ISO weeks so the effective cadence is every 14 days. A
// manual `npm run calibrate` (no --scheduled) always runs. ISO-week parity is DST-proof and needs no state.
function isoWeek(now: Date): number {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = d.getUTCDay() || 7; // Mon=1..Sun=7
  d.setUTCDate(d.getUTCDate() + 4 - day); // nearest Thursday
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
}

async function main(): Promise<void> {
  const config = loadConfig();
  if (process.argv.includes('--scheduled') && isoWeek(new Date()) % 2 !== 0) {
    console.error(`Calibration skipped — odd ISO week (biweekly cadence runs on even weeks only).`);
    return;
  }
  const approveVersion = approveVersionFromArgv();
  if (process.argv.includes('--approve')) {
    if (approveVersion === null) {
      console.error('Usage: npm run calibrate -- --approve <version>  (a positive integer)');
      process.exitCode = 1;
      return;
    }
    const { markdown } = await approveCalibration(approveVersion);
    console.log('\n' + markdown + '\n');
    return;
  }
  const dryRun = process.argv.includes('--dry-run');
  const summary = await runCalibration(config, { dryRun });
  console.log('\n' + summary.markdown + '\n');
}

main().catch((e) => {
  console.error('GTM Engine calibration failed:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
