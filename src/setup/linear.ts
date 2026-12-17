// Create the Linear workflow states and labels the engine uses, on the team in GTM_LINEAR_TEAM_ID.
//
//   npm run setup:linear               create whatever is missing; existing states and labels are left alone
//   npm run setup:linear -- --dry-run  print the states and labels the engine expects, change nothing
//
// The nightly run (Coordinator.init in src/orchestrator/coordinator.ts) also ensures the workflow states and the
// labels the engine writes on start-up, but not the labels only the operator adds (`positive`, `meeting`,
// `intake` and the run-now label): only this script creates those. It also lets you see the board before the
// first run and arrange the columns the way you like. docs/linear-labels.html explains each label.

import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { ensureLabels, ensureWorkflowStates, type LabelSpec, type WorkflowStateSpec } from '../integrations/linear';
import {
  APPROVAL_LABELS,
  BRIEF_STATE,
  CHANNEL_LABELS,
  DISPOSITION_LABELS,
  HOLD_LABELS,
  LINKEDIN_SENT_LABEL,
  REQUEST_LABELS,
  SEQUENCE_LABELS,
  STAGED_LABEL,
  WORKFLOW_STATES,
} from '../orchestrator/coordinator';

/** The outcome labels the operator adds to a lead card when a prospect replies with interest or books a meeting
 *  (approvals.ts outcomeGestureFor; `meeting` outranks `positive`). The engine only reads them. */
export const OUTCOME_LABELS: LabelSpec[] = [
  { name: 'positive', color: '#57b894' },
  { name: 'meeting', color: '#26a269' },
];

/** The label intake tickets carry. The nightly intake step reads the one whose title contains "signal report"
 *  and hands its description to the SDRs as leads to verify. */
export const INTAKE_LABEL: LabelSpec = { name: 'intake', color: '#95a2b3' };

/** The label that starts a run through the optional webhook service (src/webhook.ts reads the same name). */
export function runNowLabel(env: NodeJS.ProcessEnv = process.env): LabelSpec {
  return { name: (env.GTM_RUN_NOW_LABEL || 'run-now').toLowerCase(), color: '#26b5ce' };
}

export interface BoardSpec {
  states: WorkflowStateSpec[];
  labels: LabelSpec[];
}

/** Every workflow state and label the engine reads or writes, deduplicated by name. */
export function boardSpec(): BoardSpec {
  const uniq = <T extends { name: string }>(items: T[]): T[] => {
    const seen = new Set<string>();
    return items.filter((i) => (seen.has(i.name) ? false : (seen.add(i.name), true)));
  };
  return {
    states: uniq([...WORKFLOW_STATES, BRIEF_STATE]),
    labels: uniq([
      ...APPROVAL_LABELS,
      ...REQUEST_LABELS,
      STAGED_LABEL,
      ...HOLD_LABELS,
      ...SEQUENCE_LABELS,
      ...DISPOSITION_LABELS,
      ...CHANNEL_LABELS,
      LINKEDIN_SENT_LABEL,
      ...OUTCOME_LABELS,
      INTAKE_LABEL,
      runNowLabel(),
    ]),
  };
}

export interface LinearTeam {
  id: string;
  key: string;
  name: string;
}

/** The teams the API key can see, so a new user can find their team id without leaving the terminal. */
export async function listTeams(apiKey: string): Promise<LinearTeam[]> {
  const res = await fetch('https://api.linear.app/graphql', {
    method: 'POST',
    headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: '{ teams { nodes { id key name } } }' }),
    signal: AbortSignal.timeout(30_000),
  });
  const json = (await res.json().catch(() => ({}))) as { data?: { teams?: { nodes?: LinearTeam[] } }; errors?: Array<{ message: string }> };
  if (!res.ok || json.errors?.length) {
    throw new Error(`Linear rejected the request (HTTP ${res.status}): ${json.errors?.map((e) => e.message).join('; ') ?? 'no detail'}`);
  }
  return json.data?.teams?.nodes ?? [];
}

export function formatTeams(teams: LinearTeam[]): string {
  if (teams.length === 0) return '  (none)';
  return teams.map((t) => `  ${t.key.padEnd(8)} ${t.name.padEnd(28)} ${t.id}`).join('\n');
}

function fail(message: string): never {
  process.stderr.write(`setup:linear: ${message}\n`);
  process.exit(1);
}

async function main(): Promise<void> {
  const spec = boardSpec();
  if (process.argv.includes('--dry-run')) {
    process.stdout.write(`Workflow states (${spec.states.length}):\n`);
    for (const s of spec.states) process.stdout.write(`  ${s.name.padEnd(18)} ${s.type}\n`);
    process.stdout.write(`Labels (${spec.labels.length}):\n`);
    for (const l of spec.labels) process.stdout.write(`  ${l.name}\n`);
    return;
  }

  const apiKey = process.env.LINEAR_API_KEY?.trim();
  const teamId = process.env.GTM_LINEAR_TEAM_ID?.trim();
  if (!apiKey) fail('LINEAR_API_KEY is not set.');
  if (!teamId || process.argv.includes('--teams')) {
    const teams = await listTeams(apiKey);
    process.stdout.write(`Teams this key can see:\n${formatTeams(teams)}\n`);
    if (!teamId) fail('GTM_LINEAR_TEAM_ID is not set. Copy the id of the team to use from the list above into .env.');
    return;
  }

  const states = await ensureWorkflowStates(teamId, spec.states);
  const labels = await ensureLabels(teamId, spec.labels);
  const missingStates = spec.states.filter((s) => !states[s.name]).map((s) => s.name);
  const missingLabels = spec.labels.filter((l) => !labels[l.name]).map((l) => l.name);
  if (missingStates.length || missingLabels.length) {
    fail(`some items could not be created: ${[...missingStates, ...missingLabels].join(', ')}`);
  }
  process.stdout.write(`Linear board ready: ${spec.states.length} states and ${spec.labels.length} labels present.\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
}
