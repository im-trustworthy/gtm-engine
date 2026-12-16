// PM review: the hold → board routing category mapping, and what the PM agent is given to judge a
// prospect. The PM picks the specific claim category; 'other'/absent collapses to a generic pm-hold. Every
// specific prospect claim must be sourced and an audience figure is citable only to its own audience, so
// the PM needs the lead's sources and the audiences doc, not only the drafts.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Mock } from 'vitest';

vi.mock('../agents/run-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/run-agent')>();
  return { ...actual, runAgent: vi.fn() };
});

import { runAgent } from '../agents/run-agent';
import { pmHoldToCategory, reviewOne } from './review';
import type { Coordinator } from '../orchestrator/coordinator';
import type { Draft } from './types';
import { makeRunContext, makeQualifiedLead } from '../testkit/fixtures';

describe('pmHoldToCategory', () => {
  it('undefined / "other" → generic pm-hold (Canceled)', () => {
    expect(pmHoldToCategory(undefined)).toBe('pm-hold');
    expect(pmHoldToCategory('other')).toBe('pm-hold');
  });
  it('specific PM categories pass through unchanged', () => {
    expect(pmHoldToCategory('hallucination')).toBe('hallucination');
    expect(pmHoldToCategory('unsupported-claim')).toBe('unsupported-claim');
    expect(pmHoldToCategory('stale-trigger')).toBe('stale-trigger');
  });
});

const mockRunAgent = runAgent as unknown as Mock;
const coordinator = { transition: vi.fn(), isEnabled: false } as unknown as Coordinator;

describe('reviewOne input', () => {
  beforeEach(() => mockRunAgent.mockReset());

  it('carries the lead sources, the trigger source and the audiences doc', async () => {
    const lead = makeQualifiedLead();
    lead.contact.sources = [{ label: 'Funding announcement', url: 'https://northwind.example/news/series-b' }];
    lead.contact.triggerSourceUrl = 'https://northwind.example/news/series-b';
    const d: Draft = { apolloContactId: lead.contact.apolloContactId, channel: 'email', hookId: 'new-leader', variantId: 'A', isFollowup: false, subject: 's', body: 'b', proofClaimsUsed: [] };
    mockRunAgent.mockResolvedValue({ verdicts: [{ apolloContactId: lead.contact.apolloContactId, approved: true, reason: 'ok', concerns: [] }] });

    await reviewOne(makeRunContext(), lead, [d], coordinator);

    const input = JSON.parse((mockRunAgent.mock.calls[0]![0] as { input: string }).input);
    expect(input.prospect.sources).toEqual(lead.contact.sources);
    expect(input.prospect.triggerSourceUrl).toBe('https://northwind.example/news/series-b');
    expect(typeof input.audiencesDoc).toBe('string');
    expect(input.audiencesDoc.length).toBeGreaterThan(0);
  });
});
