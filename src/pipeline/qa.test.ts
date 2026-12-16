// The deterministic LinkedIn 300-char gate (enforceLinkedinLength). Pure, so it's tested
// directly with no agent mock: an over-limit LinkedIn draft is bounced out of `passed` into
// `revisionRequests`; email/X are untouched; it's idempotent + configurable.

import { describe, it, expect, vi } from 'vitest';

vi.mock('../agents/run-agent', () => ({ runAgent: vi.fn() }));
vi.mock('../agents/tool-allowlist', () => ({ wiringFor: vi.fn(() => ({ tools: [], allowedToolNames: [], disallowedToolNames: [] })) }));

import { qa, enforceLinkedinLength } from './qa';
import { runAgent } from '../agents/run-agent';
import { makeRunContext, makeQualifiedLead } from '../testkit/fixtures';
import type { QaResult, Draft, QaFlag, PriorTouch } from './types';

const mRunAgent = runAgent as unknown as ReturnType<typeof vi.fn>;

const draft = (o: Partial<Draft> = {}): Draft =>
  ({
    apolloContactId: 'apc1',
    channel: 'linkedin',
    hookId: 'new-leader',
    variantId: 'A',
    isFollowup: false,
    body: 'short',
    proofClaimsUsed: [],
    ...o,
  }) as Draft;

const result = (passed: Draft[], revisionRequests: QaFlag[] = []): QaResult => ({
  passed,
  flagged: [],
  revisionRequests,
  summary: 'ok',
});
const long = (n: number): string => 'x'.repeat(n);

describe('enforceLinkedinLength — deterministic LinkedIn 300-char gate', () => {
  it('bounces a LinkedIn draft OVER the limit from passed → revisionRequests', () => {
    const r = enforceLinkedinLength(result([draft({ channel: 'linkedin', body: long(301) })]), 300);
    expect(r.passed).toHaveLength(0);
    expect(r.revisionRequests).toHaveLength(1);
    expect(r.revisionRequests[0]!.guardrail).toBe('linkedin-length');
    expect(r.revisionRequests[0]!.reason).toMatch(/301 characters/);
  });

  it('keeps a LinkedIn draft AT the limit (≤300) in passed', () => {
    const r = enforceLinkedinLength(result([draft({ channel: 'linkedin', body: long(300) })]), 300);
    expect(r.passed).toHaveLength(1);
    expect(r.revisionRequests).toHaveLength(0);
  });

  it('does NOT touch an over-length EMAIL draft (only LinkedIn is capped)', () => {
    const r = enforceLinkedinLength(result([draft({ channel: 'email', body: long(900), subject: 'Hi' })]), 300);
    expect(r.passed).toHaveLength(1);
    expect(r.revisionRequests).toHaveLength(0);
  });

  it('bounces ONLY the over-length LinkedIn draft in a mixed set; preserves existing revisionRequests', () => {
    const over = draft({ apolloContactId: 'c1', channel: 'linkedin', body: long(400) });
    const okLi = draft({ apolloContactId: 'c2', channel: 'linkedin', body: long(120) });
    const okEmail = draft({ apolloContactId: 'c3', channel: 'email', body: long(900), subject: 's' });
    const existing: QaFlag[] = [{ draft: draft({ apolloContactId: 'c9' }), reason: 'prior', guardrail: 'x' }];
    const r = enforceLinkedinLength(result([over, okLi, okEmail], existing), 300);
    expect(r.passed.map((d) => d.apolloContactId).sort()).toEqual(['c2', 'c3']);
    expect(r.revisionRequests).toHaveLength(2); // the prior one + the bounced one
    expect(r.revisionRequests.some((x) => x.guardrail === 'linkedin-length')).toBe(true);
  });

  it('is a referential no-op when nothing exceeds the limit, and idempotent when something did', () => {
    const clean = result([draft({ channel: 'linkedin', body: 'tiny' })]);
    expect(enforceLinkedinLength(clean, 300)).toBe(clean); // unchanged → same object
    const once = enforceLinkedinLength(result([draft({ channel: 'linkedin', body: long(301) })]), 300);
    const twice = enforceLinkedinLength(once, 300);
    expect(twice.passed).toHaveLength(0);
    expect(twice.revisionRequests).toHaveLength(1); // a second pass doesn't re-bounce
  });

  it('respects a custom maxChars (configurable limit)', () => {
    const r = enforceLinkedinLength(result([draft({ channel: 'linkedin', body: long(51) })]), 50);
    expect(r.passed).toHaveLength(0);
    expect(r.revisionRequests[0]!.reason).toMatch(/caps at 50/);
  });
});

// The gate is only a guarantee if qa() actually CALLS it — pin the wiring so a refactor that drops the
// enforceLinkedinLength() call in qa() fails loudly (the pure-helper tests above would stay green otherwise).
describe('qa() wires the deterministic LinkedIn gate (integration)', () => {
  it('bounces an over-length LinkedIn draft the agent PASSED, out of qa()s returned result', async () => {
    const d = draft({ channel: 'linkedin', body: long(350) });
    mRunAgent.mockResolvedValue({ passed: [d], flagged: [], revisionRequests: [], summary: 's' } as QaResult);
    const res = await qa(makeRunContext(), [{ apolloContactId: d.apolloContactId, drafts: [d] }], []);
    expect(res.passed).toHaveLength(0);
    expect(res.revisionRequests.some((r) => r.guardrail === 'linkedin-length')).toBe(true);
  });

  it('passes a within-limit LinkedIn draft straight through qa()', async () => {
    const d = draft({ channel: 'linkedin', body: 'short note' });
    mRunAgent.mockResolvedValue({ passed: [d], flagged: [], revisionRequests: [], summary: 's' } as QaResult);
    const res = await qa(makeRunContext(), [{ apolloContactId: d.apolloContactId, drafts: [d] }], []);
    expect(res.passed).toHaveLength(1);
    expect(res.revisionRequests).toHaveLength(0);
  });
});

// QA judges drafts but never writes them: what reaches `passed` is always the Drafter's submitted copy.
describe('qa() pins verdicts to the submitted drafts', () => {
  it('returns the submitted text when QA passes a draft it rewrote', async () => {
    const submitted = draft({ channel: 'email', body: 'Submitted body.' });
    mRunAgent.mockResolvedValue({ passed: [{ ...submitted, body: 'Rewritten by QA with a new claim.' }], flagged: [], revisionRequests: [], summary: 's' } as QaResult);
    const res = await qa(makeRunContext(), [{ apolloContactId: submitted.apolloContactId, drafts: [submitted] }], []);
    expect(res.passed).toEqual([submitted]);
  });

  it('moves a passed draft that was never submitted to flagged', async () => {
    const submitted = draft({ channel: 'email', variantId: 'A' });
    const invented = draft({ channel: 'email', variantId: 'C', body: 'Invented draft.' });
    mRunAgent.mockResolvedValue({ passed: [submitted, invented], flagged: [], revisionRequests: [], summary: 's' } as QaResult);
    const res = await qa(makeRunContext(), [{ apolloContactId: submitted.apolloContactId, drafts: [submitted] }], []);
    expect(res.passed).toEqual([submitted]);
    expect(res.flagged).toEqual([expect.objectContaining({ guardrail: 'qa-fail', draft: invented })]);
  });

  it('points a revision request at the submitted copy, and drops one for an unknown draft', async () => {
    const submitted = draft({ channel: 'email', variantId: 'A', body: 'Submitted body.' });
    mRunAgent.mockResolvedValue({
      passed: [],
      flagged: [],
      revisionRequests: [
        { draft: { ...submitted, body: 'QA edit' }, reason: 'tighten the opener' },
        { draft: draft({ channel: 'x', variantId: 'Z' }), reason: 'unknown' },
      ],
      summary: 's',
    } as QaResult);
    const res = await qa(makeRunContext(), [{ apolloContactId: submitted.apolloContactId, drafts: [submitted] }], []);
    expect(res.revisionRequests).toEqual([{ draft: submitted, reason: 'tighten the opener' }]);
  });
});

// QA must SEE the thread to catch a follow-up that repeats a prior touch or
// fabricates the relationship. Pin that the lead's priorTouches reaches the QA agent's prospectContext.
describe('qa() hands the follow-up thread to the agent (priorTouches → prospectContext)', () => {
  const agentInput = () => JSON.parse((mRunAgent.mock.calls[0]![0] as { input: string }).input);

  it('injects the lead priorTouches (subject/body/hook of every SENT touch) into prospectContext', async () => {
    mRunAgent.mockReset().mockResolvedValue({ passed: [], flagged: [], revisionRequests: [], summary: 's' } as QaResult);
    const priorTouches: PriorTouch[] = [
      { touchNumber: 1, channel: 'email', hookId: 'new-leader', subject: 'Your new VP of Marketing', body: "Hey, we're Brightwater, attribution for B2B marketing teams (120+ companies)..." },
    ];
    const lead = makeQualifiedLead({ priorTouches });
    lead.contact.apolloContactId = 'apc1';
    await qa(makeRunContext(), [{ apolloContactId: 'apc1', drafts: [draft({ apolloContactId: 'apc1', isFollowup: true, touchNumber: 2 })] }], [lead]);
    const pc = agentInput().prospectContext.find((p: { apolloContactId: string }) => p.apolloContactId === 'apc1');
    expect(pc.priorTouches).toEqual(priorTouches);
  });

  it('a Touch-1 lead carries an empty priorTouches (no thread yet)', async () => {
    mRunAgent.mockReset().mockResolvedValue({ passed: [], flagged: [], revisionRequests: [], summary: 's' } as QaResult);
    const lead = makeQualifiedLead();
    lead.contact.apolloContactId = 'apc1';
    await qa(makeRunContext(), [{ apolloContactId: 'apc1', drafts: [draft({ apolloContactId: 'apc1' })] }], [lead]);
    const pc = agentInput().prospectContext.find((p: { apolloContactId: string }) => p.apolloContactId === 'apc1');
    expect(pc.priorTouches).toEqual([]);
  });
});

// CRITICAL: without audiencesDoc, QA has no way to tell a legitimate, audience-matched stat from an
// unsupported claim and would strike it.
describe('qa() injects the real audiencesDoc doc', () => {
  it('threads audiencesDoc alongside companyDoc/voiceDoc', async () => {
    mRunAgent.mockReset().mockResolvedValue({ passed: [], flagged: [], revisionRequests: [], summary: 's' } as QaResult);
    await qa(makeRunContext(), [], []);
    const input = JSON.parse((mRunAgent.mock.calls[0]![0] as { input: string }).input);
    expect(typeof input.audiencesDoc).toBe('string');
    expect(input.audiencesDoc.length).toBeGreaterThan(0);
    expect(input.audiencesDoc).toContain('How agents use this file');
    expect(input.task).toContain('AUDIENCE STATS');
  });
});
