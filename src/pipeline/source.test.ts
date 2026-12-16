// source(): one SDR per profile segment, each with its own brief. Mocks runAgent so the real segment
// selection and input building run against a canned pool. The example profile has three segments:
// b2b_software (no floor), fintech (a vertical-scoped floor) and agencies (a segment-wide floor, no
// audiences doc).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';

vi.mock('../agents/run-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/run-agent')>();
  return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from '../agents/run-agent';
import { source, mergePools, sizeFloorBrief } from './source';
import { makeRunContext, makeCandidateContact } from '../testkit/fixtures';
import type { IntakeResult, CandidatePool } from './types';
import type { Segment } from '../profile/index';

const mockRunAgent = runAgent as unknown as Mock;

function makeIntakeResult(overrides: Partial<IntakeResult> = {}): IntakeResult {
  return {
    learnings: null,
    apolloPlaybook: null,
    salesRoundupTranscripts: null,
    hookPerformance: [],
    conversionByTier: [],
    emailBudgetRemaining: 0,
    signalReport: null,
    intakeTickets: [],
    sendsDetected: 0,
    repliesDetected: 0,
    sendsReconciled: 0,
    recentMemory: [],
    recentDraftEdits: [],
    gaps: [],
    ...overrides,
  };
}

const emptyPool: CandidatePool = { accounts: [], contacts: [], keyInsights: [] };

function poolFor(domain: string, contactId: string): CandidatePool {
  const contact = makeCandidateContact({ apolloContactId: contactId, accountRef: 'a1', companyName: domain, segmentKey: undefined });
  return {
    accounts: [
      {
        ref: 'a1',
        companyName: domain,
        domain,
        triggerSignal: contact.triggerSignal,
        signalSource: contact.signalSource,
        icpFitRationale: contact.icpFitRationale,
      },
    ],
    contacts: [contact],
    keyInsights: [],
  };
}

type SdrInput = {
  task: string;
  role: string;
  hardExclusions?: string;
  audiencesDoc?: string;
  companyDoc?: string;
  apolloFilters?: { personTitles: string[]; excludeDomains: string[] };
  focusIndustries?: string[];
  targetCandidateCount?: number;
  hookCatalog?: Array<{ id: string }>;
};

function inputsByRole(): Record<string, SdrInput> {
  const byRole: Record<string, SdrInput> = {};
  for (const call of mockRunAgent.mock.calls) {
    const input = JSON.parse((call[0] as { input: string }).input);
    byRole[input.role as string] = input;
  }
  return byRole;
}

beforeEach(() => mockRunAgent.mockReset());

describe('source() — one SDR per segment', () => {
  it('runs exactly one SDR per profile segment with that segment\'s industries and target', async () => {
    mockRunAgent.mockResolvedValue(emptyPool);
    const ctx = makeRunContext();
    await source(ctx, makeIntakeResult());
    const segments = ctx.config.sourcing.segments;
    expect(mockRunAgent).toHaveBeenCalledTimes(segments.length);
    const byRole = inputsByRole();
    for (const s of segments) {
      expect(byRole[s.label]!.focusIndustries).toEqual(s.industries);
      expect(byRole[s.label]!.targetCandidateCount).toBe(s.targetCount);
      expect(byRole[s.label]!.task).toContain(s.focus);
    }
  });

  it('gives every SDR the company doc and the profile\'s Apollo filters', async () => {
    mockRunAgent.mockResolvedValue(emptyPool);
    const ctx = makeRunContext();
    await source(ctx, makeIntakeResult());
    for (const input of Object.values(inputsByRole())) {
      expect(input.companyDoc).toContain('Brightwater Data');
      expect(input.apolloFilters!.personTitles.length).toBeGreaterThan(0);
      expect(input.apolloFilters!.excludeDomains).toContain('brightwater.example');
    }
  });
});

describe('source() — size floors', () => {
  it('injects hardExclusions only into segments with a size floor', async () => {
    mockRunAgent.mockResolvedValue(emptyPool);
    await source(makeRunContext(), makeIntakeResult());
    const byRole = inputsByRole();
    expect(byRole['SDR-1 · B2B software']).not.toHaveProperty('hardExclusions');
    expect(byRole['SDR-1 · B2B software']!.task).not.toMatch(/HARD EXCLUSION/);

    const fintech = byRole['SDR-2 · Fintech and payments']!;
    expect(fintech.hardExclusions).toMatch(/FEWER than 50 employees/);
    expect(fintech.hardExclusions).toMatch(/crypto \/ blockchain \/ web3/);
    expect(fintech.hardExclusions).toMatch(/payments are not affected/);
    expect(fintech.task).toMatch(/HARD EXCLUSION/);

    const agencies = byRole['SDR-3 · B2B marketing agencies']!;
    expect(agencies.hardExclusions).toMatch(/companies in this segment with FEWER than 15 employees/);
  });

  it('injects nothing anywhere when no segment has a floor', async () => {
    mockRunAgent.mockResolvedValue(emptyPool);
    const base = makeRunContext().config;
    const segments = base.sourcing.segments.map(({ sizeFloor: _drop, ...s }) => s as Segment);
    const ctx = makeRunContext({ config: { ...base, sourcing: { ...base.sourcing, segments } } });
    await source(ctx, makeIntakeResult());
    for (const input of Object.values(inputsByRole())) {
      expect(input).not.toHaveProperty('hardExclusions');
      expect(input.task).not.toMatch(/HARD EXCLUSION/);
    }
  });

  it('sizeFloorBrief returns null for a missing or zero floor', () => {
    const seg = makeRunContext().config.sourcing.segments[0]!;
    expect(sizeFloorBrief({ ...seg, sizeFloor: undefined })).toBeNull();
    expect(sizeFloorBrief({ ...seg, sizeFloor: { minEmployees: 0, reason: 'off' } })).toBeNull();
  });
});

describe('source() — hook catalogue', () => {
  it('gives every SDR the profile hook ids so suggestedHookId can be exact', async () => {
    mockRunAgent.mockResolvedValue(emptyPool);
    await source(makeRunContext(), makeIntakeResult());
    for (const input of Object.values(inputsByRole())) {
      const ids = (input.hookCatalog ?? []).map((h) => h.id);
      expect(ids).toEqual(expect.arrayContaining(['dirty-crm', 'migration-moment', 'novel-angle']));
      expect(input.task).toContain('the EXACT id from `hookCatalog`');
    }
  });
});

describe('source() — audiences doc', () => {
  it('sends audiences.md only to segments that use it', async () => {
    mockRunAgent.mockResolvedValue(emptyPool);
    await source(makeRunContext(), makeIntakeResult());
    const byRole = inputsByRole();
    for (const role of ['SDR-1 · B2B software', 'SDR-2 · Fintech and payments']) {
      expect(byRole[role]!.audiencesDoc).toContain('How agents use this file');
      expect(byRole[role]!.task).toContain('AUDIENCES (the `audiencesDoc` field)');
    }
    const agencies = byRole['SDR-3 · B2B marketing agencies']!;
    expect(agencies).not.toHaveProperty('audiencesDoc');
    expect(agencies.task).not.toContain('AUDIENCES (the `audiencesDoc` field)');
  });
});

describe('source() — a failing segment', () => {
  it('logs the failure and keeps the other segments\' pools', async () => {
    mockRunAgent
      .mockRejectedValueOnce(new Error('timed out'))
      .mockResolvedValue(poolFor('northwind.example', 'p1'));
    const ctx = makeRunContext();
    const pool = await source(ctx, makeIntakeResult());
    expect(ctx.runLog.some((l) => /failed: timed out/.test(l.message))).toBe(true);
    expect(pool.contacts.map((c) => c.apolloContactId)).toEqual(['p1']);
  });
});

describe('mergePools', () => {
  const segments = makeRunContext().config.sourcing.segments.slice(0, 2);
  const pool = poolFor;

  it('namespaces account refs per segment and stamps the segment key', () => {
    const merged = mergePools([pool('one.example', 'p1'), pool('two.example', 'p2')], segments);
    expect(merged.accounts.map((a) => a.ref)).toEqual(['b0:a1', 'b1:a1']);
    expect(merged.contacts.map((c) => [c.accountRef, c.segmentKey])).toEqual([
      ['b0:a1', segments[0]!.key],
      ['b1:a1', segments[1]!.key],
    ]);
  });

  it('dedupes a contact sourced by two segments, keeping the first', () => {
    const merged = mergePools([pool('one.example', 'p1'), pool('two.example', 'p1')], segments);
    expect(merged.contacts).toHaveLength(1);
    expect(merged.contacts[0]!.segmentKey).toBe(segments[0]!.key);
  });

  it('drops accounts on the excludeDomains list, with their contacts', () => {
    const config = makeRunContext().config;
    const merged = mergePools([pool('https://www.brightwater.example/about', 'p1'), pool('two.example', 'p2')], segments, config);
    expect(merged.accounts.map((a) => a.domain)).toEqual(['two.example']);
    expect(merged.contacts.map((c) => c.apolloContactId)).toEqual(['p2']);
  });

  it('joins key-insight buckets that share a name, without repeating an item', () => {
    const a = { ...pool('one.example', 'p1'), keyInsights: [{ bucket: 'Funding and launches', items: ['Northwind raised a Series B'] }] };
    const b = {
      ...pool('two.example', 'p2'),
      keyInsights: [
        { bucket: 'funding  and launches', items: ['Northwind raised a Series B', 'Kestrel Pay launched in Canada'] },
        { bucket: 'Hiring signals', items: ['Harbor Ledger hired a VP of Marketing'] },
      ],
    };
    const merged = mergePools([a, b], segments);
    expect(merged.keyInsights).toEqual([
      { bucket: 'Funding and launches', items: ['Northwind raised a Series B', 'Kestrel Pay launched in Canada'] },
      { bucket: 'Hiring signals', items: ['Harbor Ledger hired a VP of Marketing'] },
    ]);
  });
});
