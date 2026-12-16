// Self-check: `npm run check`.
//
// Confirms the engine is configured coherently without making any agent or network call:
//   • the Claude credential matches GTM_AUTH_MODE
//   • the seller profile loads and validates
//   • the config invariants hold
//   • every agent prompt file resolves on disk
// Then prints the per-agent tool allowlist and the external services each integration needs.

import 'dotenv/config';
import { checkAuthStartup } from './agents/auth';
import { loadConfig, validateConfig } from './config';
import { checkPromptFiles } from './agents/prompt-loader';
import { AGENT_KEYS } from './prompts/index';
import { AGENTS } from './agents/registry';
import { buildMcpServers } from './integrations/mcp';
import { groundingDocs } from './grounding/registry';
import { checkProfile, loadCompanyMeta, profileDir } from './profile/index';

function main(): void {
  const failures: string[] = [];

  let authLine: string;
  try {
    authLine = `${checkAuthStartup(process.env).mode} ✓`;
  } catch (e) {
    authLine = `FAIL — ${e instanceof Error ? e.message : String(e)}`;
    failures.push('auth');
  }

  const profileProblems = checkProfile();
  if (profileProblems.length > 0) {
    console.log('GTM Engine self-check\n');
    console.log(`Auth mode:            ${authLine}`);
    console.log(`Profile:              ${profileDir()}`);
    for (const p of profileProblems) console.log(`  ✗ ${p}`);
    console.log('\nSelf-check: FAIL ✗');
    process.exitCode = 1;
    return;
  }

  const company = loadCompanyMeta();
  const config = loadConfig();
  const configProblems = validateConfig(config);
  const missingPrompts = checkPromptFiles();
  if (configProblems.length > 0) failures.push('config');
  if (missingPrompts.length > 0) failures.push('prompts');

  console.log('GTM Engine self-check\n');
  console.log(`Auth mode:            ${authLine}`);
  console.log(`Profile:              ${company.name} (${config.profileDir})`);
  console.log(`Segments:             ${config.sourcing.segments.map((s) => `${s.key} (${s.targetCount})`).join(', ')}`);
  console.log(`Rollout phase:        ${config.rolloutPhase} (A = dry run: no Gmail drafts, no Apollo credits)`);
  console.log(`Timezone / deliver:   ${config.timezone} by ${config.deliverBy}`);
  console.log(`Email staging cap:    ${config.emailStagingCapEnabled ? `${config.emailCapPerRolling7Days}/7d, ${config.emailDraftsPerDayMax}/day (enforced)` : 'off — every approved lead drafts'}  |  enrichment budget: ${config.nightlyEnrichmentBudgetCredits} credit(s)`);
  console.log(`Apollo credits:       run ${config.apolloRunCreditBudget} / month ${config.apolloMonthlyCreditBudget} (send and sequence endpoints always blocked)`);
  console.log(`Qualified target:     ${config.dailyQualifiedTarget.min}–${config.dailyQualifiedTarget.max}  |  per segment: ${config.perSegmentQualifiedTarget}  |  min score: ${config.minScoreToPursue}`);

  console.log(`\nPrompt files:         ${missingPrompts.length === 0 ? `all ${AGENT_KEYS.length} resolve ✓` : 'MISSING: ' + missingPrompts.join(', ')}`);
  console.log(`Config invariants:    ${configProblems.length === 0 ? 'ok ✓' : configProblems.join('; ')}`);
  console.log(`Grounding docs:       ${groundingDocs().length} registered (proof bank: company.md)`);

  console.log('\nPer-agent tool allowlist (least privilege):');
  for (const a of Object.values(AGENTS)) {
    const surfaces = a.tools.length ? a.tools.map((t) => t.surface).join(', ') : '(none)';
    console.log(`  ${a.operatorFacing ? '*' : ' '} ${a.name.padEnd(34)} ${surfaces}`);
  }
  console.log('  (* = operator-facing; only the PM)');

  console.log('\nIntegrations and the credentials they read:');
  for (const s of buildMcpServers()) {
    console.log(`  ${s.id.padEnd(9)} ${s.authEnv.join(' + ')}`);
  }

  console.log(`\nSelf-check: ${failures.length === 0 ? 'PASS ✓' : `FAIL ✗ (${failures.join(', ')})`}`);
  if (failures.length > 0) process.exitCode = 1;
}

main();
