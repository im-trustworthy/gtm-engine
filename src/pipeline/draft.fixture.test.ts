// Fast single-agent harness for the Drafter phase.
//
// Mocks the runAgent SEAM (not the Agent SDK generator) to a canned, schema-valid Drafter result, then
// runs the REAL draft()/redraft() so scrubDraft, hook-id normalization, and dash-scrubbing execute for
// real — in <1s, fully inert (no SDK, Apollo, Linear, or Supabase). The profile docs draft() reads
// are the committed example profile, so no fs stub is needed.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';

// Preserve every real export (toolName is consumed at import by tool-allowlist) and override only runAgent.
vi.mock('../agents/run-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/run-agent')>();
  return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from '../agents/run-agent';
import { draft, redraft } from './draft';
import { DraftResultSchema, RedraftResultSchema } from '../agents/schemas';
import type { Draft } from './types';
import { makeRunContext, makeQualifiedLead, cannedDraftResult, emptyEnrichResult } from '../testkit/fixtures';

const mockRunAgent = runAgent as unknown as Mock;
const hookGaps = (ctx: { runLog: Array<{ message: string }> }) => ctx.runLog.filter((g) => g.message.includes('hook collapsed'));

beforeEach(() => mockRunAgent.mockReset());

const firstDraft = (pkgs: Awaited<ReturnType<typeof draft>>) => {
  expect(pkgs).toHaveLength(1);
  const drafts = pkgs[0]!.drafts;
  expect(drafts).toHaveLength(1);
  return drafts[0]!;
};

describe('draft() fast harness — produce boundary over a canned Drafter result', () => {
  it('passes a canonical hook id through unchanged and logs no collapse', async () => {
    mockRunAgent.mockResolvedValue(cannedDraftResult({ hookId: 'new-leader' }));
    const ctx = makeRunContext();
    const d = firstDraft(await draft(ctx, [makeQualifiedLead()], emptyEnrichResult()));
    expect(d.hookId).toBe('new-leader');
    expect(hookGaps(ctx)).toHaveLength(0);
    expect(mockRunAgent).toHaveBeenCalledTimes(1);
  });

  it('folds format drift (casing/prefix) onto the bare slug', async () => {
    mockRunAgent.mockResolvedValue(cannedDraftResult({ hookId: 'HOOK-New-Leader' }));
    const ctx = makeRunContext();
    const d = firstDraft(await draft(ctx, [makeQualifiedLead()], emptyEnrichResult()));
    expect(d.hookId).toBe('new-leader');
  });

  it('scrubs the em-dash "AI tell" out of the body', async () => {
    mockRunAgent.mockResolvedValue(cannedDraftResult({ body: 'Saw the launch — strong timing — lets talk.' }));
    const ctx = makeRunContext();
    const d = firstDraft(await draft(ctx, [makeQualifiedLead()], emptyEnrichResult()));
    expect(d.body).not.toMatch(/—|--/);
    expect(d.body).toContain(' - ');
  });

  it('stays inert: the agent seam is mocked, never the real SDK', async () => {
    mockRunAgent.mockResolvedValue(cannedDraftResult());
    const ctx = makeRunContext();
    await draft(ctx, [makeQualifiedLead()], emptyEnrichResult());
    expect(mockRunAgent).toHaveBeenCalledOnce();
  });
});

describe('draft() canonicalizes an off-catalog hook id and logs the collapse', () => {
  it('folds a semantic one-off to its canonical hook and records a gap', async () => {
    mockRunAgent.mockResolvedValue(cannedDraftResult({ hookId: 'board-reporting-retail' }));
    const ctx = makeRunContext();
    const d = firstDraft(await draft(ctx, [makeQualifiedLead()], emptyEnrichResult()));
    expect(d.hookId).toBe('board-reporting');
    const gaps = hookGaps(ctx);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]!.message).toContain("'board-reporting-retail' -> 'board-reporting'");
  });
});

describe('redraft() applies the same produce-boundary guarantee', () => {
  it('canonicalizes the revised draft hook id and logs the collapse', async () => {
    const flawed: Draft = {
      apolloContactId: 'apc_1', channel: 'linkedin', hookId: 'new-leader', variantId: 'li-connect-v1',
      isFollowup: false, body: 'original copy', proofClaimsUsed: ['120+ B2B companies use Brightwater'],
    };
    const redraftResult = { drafts: [{ ...flawed, hookId: 'crm-cleanup-conversion', body: 'revised copy' }] };
    expect(() => RedraftResultSchema.parse(redraftResult)).not.toThrow(); // canned payload honors the contract
    mockRunAgent.mockResolvedValue(redraftResult);
    const ctx = makeRunContext();
    const out = await redraft(
      ctx,
      [{ draft: flawed, reason: 'tighten the open' }],
      new Map([['apc_1', makeQualifiedLead()]]),
      [{ apolloContactId: 'apc_1', drafts: [flawed] }],
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.hookId).toBe('dirty-crm');
    expect(hookGaps(ctx).length).toBeGreaterThan(0);
  });
});

describe('fixture self-validation — canned payloads honor the live schema', () => {
  it('cannedDraftResult parses under DraftResultSchema', () => {
    expect(() => DraftResultSchema.parse(cannedDraftResult({ hookId: 'board-reporting-retail' }))).not.toThrow();
  });
});

// The profile's audiences doc (audience segments), threaded alongside companyDoc/voiceDoc into both
// draft() and redraft().
describe('audiencesDoc injection', () => {
  it('draft() injects the real audiencesDoc doc', async () => {
    mockRunAgent.mockResolvedValue(cannedDraftResult());
    const ctx = makeRunContext();
    await draft(ctx, [makeQualifiedLead()], emptyEnrichResult());
    const input = JSON.parse((mockRunAgent.mock.calls[0]![0] as { input: string }).input);
    expect(typeof input.audiencesDoc).toBe('string');
    expect(input.audiencesDoc.length).toBeGreaterThan(0);
    expect(input.audiencesDoc).toContain('How agents use this file');
    expect(input.task).toContain('AUDIENCES DOC');
  });

  it('redraft() injects the real audiencesDoc doc', async () => {
    const flawed: Draft = {
      apolloContactId: 'apc_1', channel: 'linkedin', hookId: 'new-leader', variantId: 'li-connect-v1',
      isFollowup: false, body: 'original copy', proofClaimsUsed: ['120+ B2B companies use Brightwater'],
    };
    mockRunAgent.mockResolvedValue({ drafts: [{ ...flawed, body: 'revised copy' }] });
    const ctx = makeRunContext();
    await redraft(
      ctx,
      [{ draft: flawed, reason: 'tighten the open' }],
      new Map([['apc_1', makeQualifiedLead()]]),
      [{ apolloContactId: 'apc_1', drafts: [flawed] }],
    );
    const input = JSON.parse((mockRunAgent.mock.calls[0]![0] as { input: string }).input);
    expect(typeof input.audiencesDoc).toBe('string');
    expect(input.audiencesDoc.length).toBeGreaterThan(0);
  });
});

// The operator signs every draft: GTM_OPERATOR_NAME reaches the Drafter, never a voice-sample name.
describe('signOffName', () => {
  it('draft() passes the operator name from config', async () => {
    mockRunAgent.mockResolvedValue(cannedDraftResult());
    const ctx = makeRunContext();
    ctx.config.operatorName = 'Jordan Vale';
    await draft(ctx, [makeQualifiedLead()], emptyEnrichResult());
    const input = JSON.parse((mockRunAgent.mock.calls[0]![0] as { input: string }).input);
    expect(input.signOffName).toBe('Jordan Vale');
  });

  it('draft() passes null when no operator name is set', async () => {
    mockRunAgent.mockResolvedValue(cannedDraftResult());
    const ctx = makeRunContext();
    ctx.config.operatorName = '  ';
    await draft(ctx, [makeQualifiedLead()], emptyEnrichResult());
    const input = JSON.parse((mockRunAgent.mock.calls[0]![0] as { input: string }).input);
    expect(input.signOffName).toBeNull();
  });
});
