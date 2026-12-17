import { describe, it, expect, vi, afterEach } from 'vitest';

const linearMocks = vi.hoisted(() => ({
  ensureWorkflowStates: vi.fn(async () => ({})),
  ensureLabels: vi.fn(async () => ({})),
}));
vi.mock('../integrations/linear', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../integrations/linear')>();
  return { ...actual, ...linearMocks };
});

import { boardSpec, formatTeams, INTAKE_LABEL, listTeams, OUTCOME_LABELS, runNowLabel } from './linear';
import { Coordinator } from '../orchestrator/coordinator';
import { loadConfig } from '../config';

afterEach(() => {
  delete process.env.LINEAR_API_KEY;
  vi.clearAllMocks();
});

describe('boardSpec', () => {
  it('has unique state and label names', () => {
    const { states, labels } = boardSpec();
    expect(new Set(states.map((s) => s.name)).size).toBe(states.length);
    expect(new Set(labels.map((l) => l.name)).size).toBe(labels.length);
  });

  it('includes the operator gesture labels, the outcome labels, the intake label and the run-now label', () => {
    const names = boardSpec().labels.map((l) => l.name);
    for (const n of ['approved', 'hold', 'request', 'positive', 'meeting', INTAKE_LABEL.name, 'run-now']) expect(names).toContain(n);
    expect(OUTCOME_LABELS.map((l) => l.name)).toEqual(['positive', 'meeting']);
  });

  it('creates the operator-only labels here, not in the nightly run, which never writes them', async () => {
    process.env.LINEAR_API_KEY = 'lin_test_placeholder';
    const coordinator = new Coordinator({ ...loadConfig(), linearTeamId: 'team-placeholder' });
    await coordinator.init();
    const ensuredLabels = ((linearMocks.ensureLabels.mock.calls[0] as unknown[])[1] as Array<{ name: string }>).map((l) => l.name);
    for (const n of ['positive', 'meeting', INTAKE_LABEL.name, 'run-now']) expect(ensuredLabels).not.toContain(n);
  });

  it('names the run-now label the way the webhook reads it', () => {
    expect(runNowLabel({}).name).toBe('run-now');
    expect(runNowLabel({ GTM_RUN_NOW_LABEL: 'Go-Now' }).name).toBe('go-now');
  });

  it('includes the lifecycle columns and the Daily Brief column', () => {
    const names = boardSpec().states.map((s) => s.name);
    for (const n of ['Sourced', 'Qualified', 'Ready for Review', 'Approved', 'Staged', 'Daily Brief']) expect(names).toContain(n);
  });

  it('covers every state and label the nightly run ensures, so the script never falls behind it', async () => {
    process.env.LINEAR_API_KEY = 'lin_test_placeholder';
    const coordinator = new Coordinator({ ...loadConfig(), linearTeamId: 'team-placeholder' });
    await coordinator.init();
    const ensuredStates = ((linearMocks.ensureWorkflowStates.mock.calls[0] as unknown[])[1] as Array<{ name: string }>).map((s) => s.name);
    const ensuredLabels = ((linearMocks.ensureLabels.mock.calls[0] as unknown[])[1] as Array<{ name: string }>).map((l) => l.name);
    const spec = boardSpec();
    expect(spec.states.map((s) => s.name)).toEqual(expect.arrayContaining(ensuredStates));
    expect(spec.labels.map((l) => l.name)).toEqual(expect.arrayContaining(ensuredLabels));
  });
});

describe('listTeams', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('returns the teams the key can see and prints one per line', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: { teams: { nodes: [{ id: 'team-uuid-1', key: 'OUT', name: 'Outbound' }] } } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const teams = await listTeams('lin_test_placeholder');
    expect(teams).toEqual([{ id: 'team-uuid-1', key: 'OUT', name: 'Outbound' }]);
    expect(formatTeams(teams)).toContain('team-uuid-1');
    expect(formatTeams([])).toBe('  (none)');
  });

  it('surfaces a GraphQL error instead of returning an empty list', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ errors: [{ message: 'Authentication required' }] }), { status: 400 })));
    await expect(listTeams('bad')).rejects.toThrow(/Authentication required/);
  });
});
