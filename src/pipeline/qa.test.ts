// The deterministic LinkedIn 300-char gate (enforceLinkedinLength). Pure, so it's tested
// directly with no agent mock: an over-limit LinkedIn draft is bounced out of `passed` into
// `revisionRequests`; email/X are untouched; it's idempotent + configurable.

import { describe, it, expect, vi } from 'vitest';

vi.mock('../agents/run-agent', () => ({ runAgent: vi.fn() }));
vi.mock('../agents/tool-allowlist', () => ({ wiringFor: vi.fn(() => ({ tools: [], allowedToolNames: [], disallowedToolNames: [] })) }));

import { qa, enforceLinkedinLength, normalizeSourceUrl, unverifiedProspectSources, enforceSourceVerification } from './qa';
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

// QA used to accept any URL the Drafter put in prospectSources. Now a URL the SDR did not supply must be
// fetched by QA in the same pass and confirmed, or the draft goes back for revision.
describe('normalizeSourceUrl', () => {
  it.each([
    ['https://www.Northwind.example/news/', 'northwind.example/news'],
    ['http://northwind.example/news#team', 'northwind.example/news'],
    ['https://northwind.example/news?id=7', 'northwind.example/news?id=7'],
    ['https://northwind.example:8443/a', 'northwind.example:8443/a'],
  ])('%s → %s', (raw, want) => expect(normalizeSourceUrl(raw)).toBe(want));
  it('refuses non-http and unparseable values', () => {
    expect(normalizeSourceUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeSourceUrl('see the press release')).toBeNull();
  });
});

describe('unverifiedProspectSources', () => {
  const lead = makeQualifiedLead(); // apc_1, sources + trigger URL https://example.com/northwind-new-vp
  const d = (sources: Array<{ claim: string; url: string }>, o: Partial<Draft> = {}) =>
    draft({ apolloContactId: 'apc_1', channel: 'email', prospectSources: sources, ...o });

  it('accepts a URL the SDR supplied, in any equivalent form', () => {
    const pkg = { apolloContactId: 'apc_1', drafts: [d([{ claim: 'new VP', url: 'http://www.example.com/northwind-new-vp/' }])] };
    expect(unverifiedProspectSources([pkg], [lead])).toEqual([]);
  });

  it('lists a URL only the Drafter cites, with a ref, and a URL from another lead does not count', () => {
    const other = makeQualifiedLead({ contact: { ...makeQualifiedLead().contact, apolloContactId: 'apc_2', sources: [{ label: 'x', url: 'https://northwind.example/funding' }] } });
    const pkg = { apolloContactId: 'apc_1', drafts: [d([{ claim: 'raised a round', url: 'https://northwind.example/funding' }, { claim: 'new VP', url: 'https://example.com/northwind-new-vp' }])] };
    const checks = unverifiedProspectSources([pkg], [lead, other]);
    expect(checks).toEqual([expect.objectContaining({ ref: 'S1', apolloContactId: 'apc_1', claim: 'raised a round', url: 'https://northwind.example/funding' })]);
  });

  it('a lead with no SDR sources (or no lead at all) lists every cited URL', () => {
    const pkg = { apolloContactId: 'apc_9', drafts: [d([{ claim: 'a', url: 'https://a.example/1' }, { claim: 'b', url: 'not a url' }], { apolloContactId: 'apc_9' })] };
    expect(unverifiedProspectSources([pkg], []).map((c) => c.ref)).toEqual(['S1', 'S2']);
  });
});

describe('enforceSourceVerification', () => {
  const cited = draft({ apolloContactId: 'apc_1', channel: 'email', variantId: 'A', prospectSources: [{ claim: 'raised a round', url: 'https://northwind.example/funding' }] });
  const clean = draft({ apolloContactId: 'apc_1', channel: 'email', variantId: 'B' });
  const checks = unverifiedProspectSources([{ apolloContactId: 'apc_1', drafts: [cited, clean] }], [makeQualifiedLead()]);
  const withVerdict = (supportsClaim: boolean): QaResult => ({ ...result([cited, clean]), sourceVerdicts: [{ ref: 'S1', supportsClaim, note: 'page is about hiring' }] });

  it('keeps a draft whose cited URL QA fetched and confirmed', () => {
    const out = enforceSourceVerification(withVerdict(true), checks, new Set(['northwind.example/funding']));
    expect(out.passed).toEqual([cited, clean]);
  });

  it('bounces a draft whose URL QA never fetched, even with a supportsClaim verdict', () => {
    const out = enforceSourceVerification(withVerdict(true), checks, new Set());
    expect(out.passed).toEqual([clean]);
    expect(out.revisionRequests).toEqual([expect.objectContaining({ draft: cited, guardrail: 'unverified-source', reason: expect.stringMatching(/^Unverified source: .*was not fetched/) })]);
  });

  it('bounces a draft QA fetched but found unsupported, or left without a verdict', () => {
    const unsupported = enforceSourceVerification(withVerdict(false), checks, new Set(['northwind.example/funding']));
    expect(unsupported.revisionRequests[0]!.reason).toMatch(/does not support "raised a round" \(page is about hiring\)/);
    const noVerdict = enforceSourceVerification(result([cited]), checks, new Set(['northwind.example/funding']));
    expect(noVerdict.revisionRequests[0]!.reason).toMatch(/no verdict/);
  });
});

describe('qa() wires the source check (integration)', () => {
  it('hands QA the unverified URLs and bounces the draft when QA does not fetch them', async () => {
    const cited = draft({ apolloContactId: 'apc_1', channel: 'email', prospectSources: [{ claim: 'raised a round', url: 'https://northwind.example/funding' }] });
    mRunAgent.mockReset().mockResolvedValue({ ...result([cited]), sourceVerdicts: [{ ref: 'S1', supportsClaim: true }] });
    const res = await qa(makeRunContext(), [{ apolloContactId: 'apc_1', drafts: [cited] }], [makeQualifiedLead()]);
    const input = JSON.parse(mRunAgent.mock.calls[0]![0].input);
    expect(input.sourceChecks).toEqual([{ ref: 'S1', apolloContactId: 'apc_1', channel: 'email', variantId: 'A', claim: 'raised a round', url: 'https://northwind.example/funding' }]);
    expect(res.passed).toEqual([]);
    expect(res.revisionRequests[0]!.guardrail).toBe('unverified-source');
  });

  it('passes the draft when QA fetched the URL during its run and confirmed it', async () => {
    const cited = draft({ apolloContactId: 'apc_1', channel: 'email', prospectSources: [{ claim: 'raised a round', url: 'https://northwind.example/funding' }] });
    mRunAgent.mockReset().mockImplementation(async (opts: any) => {
      opts.onToolUse('WebFetch', { url: 'https://www.northwind.example/funding/', prompt: 'does it say they raised?' });
      opts.onToolUse('WebSearch', { query: 'northwind funding' });
      return { ...result([cited]), sourceVerdicts: [{ ref: 'S1', supportsClaim: true }] };
    });
    const res = await qa(makeRunContext(), [{ apolloContactId: 'apc_1', drafts: [cited] }], [makeQualifiedLead()]);
    expect(res.passed).toEqual([cited]);
  });

  it('needs nothing from QA when every cited URL came from the SDR', async () => {
    const cited = draft({ apolloContactId: 'apc_1', channel: 'email', prospectSources: [{ claim: 'new VP', url: 'https://example.com/northwind-new-vp' }] });
    mRunAgent.mockReset().mockResolvedValue(result([cited]));
    const res = await qa(makeRunContext(), [{ apolloContactId: 'apc_1', drafts: [cited] }], [makeQualifiedLead()]);
    expect(JSON.parse(mRunAgent.mock.calls[0]![0].input).sourceChecks).toEqual([]);
    expect(res.passed).toEqual([cited]);
  });
});
