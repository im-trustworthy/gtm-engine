// runLeadChain wiring: the safety contract is that a lead's drafts are
// persisted PER-LEAD, inside runLeadChain, BEFORE it returns — so a mid-run death loses at most the
// in-flight lead. The companion pipeline-persistence.test.ts pins persistOneLeadCrm in isolation; THIS test
// pins the WIRING: that runLeadChain actually invokes persistence for the lead it just computed (a future
// refactor that dropped the call, or moved it after the return, would be caught here). The phase functions
// (draft / qa / review + ticket advances) are mocked to a minimal outcome so the test is fast + deterministic;
// we assert the OBSERVABLE persistence effect (upsertDraft / setContactStatus) fired during the call.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../integrations/supabase', async (importActual) => {
  const actual = await importActual<typeof import('../integrations/supabase')>();
  return { ...actual, upsertDraft: vi.fn(), setContactStatus: vi.fn() };
});
vi.mock('../pipeline/draft', () => ({ draft: vi.fn(), redraft: vi.fn() }));
vi.mock('../pipeline/qa', () => ({ qa: vi.fn() }));
vi.mock('../pipeline/review', () => ({ reviewOne: vi.fn() }));
vi.mock('./ticket-lifecycle', () => ({ openTickets: vi.fn(), advanceDrafting: vi.fn(), advanceQa: vi.fn() }));

import { runLeadChain } from './pipeline';
import { upsertDraft, setContactStatus } from '../integrations/supabase';
import { draft } from '../pipeline/draft';
import { qa } from '../pipeline/qa';
import { reviewOne } from '../pipeline/review';
import { makeRunContext, makeQualifiedLead, emptyEnrichResult } from '../testkit/fixtures';
import type { Coordinator } from './coordinator';
import type { Draft, DraftPackage, QaResult, ReviewedLead } from '../pipeline/types';

const upsertDraftMock = vi.mocked(upsertDraft);
const setContactStatusMock = vi.mocked(setContactStatus);
const draftMock = vi.mocked(draft);
const qaMock = vi.mocked(qa);
const reviewOneMock = vi.mocked(reviewOne);

const aDraft = (apolloContactId: string): Draft => ({
  apolloContactId,
  channel: 'email',
  hookId: 'new-leader',
  variantId: 'v1',
  isFollowup: false,
  subject: 'Idea for you',
  body: 'Hi — quick CRM cleanup idea.',
  proofClaimsUsed: [],
  prospectSources: [],
});

// Wire the mocked phases to produce ONE passed draft for `lead`, with the given PM decision.
function stageChain(lead: ReturnType<typeof makeQualifiedLead>, approved: boolean, pmReason: string): Draft {
  const d = aDraft(lead.contact.apolloContactId);
  draftMock.mockResolvedValue([{ apolloContactId: lead.contact.apolloContactId, drafts: [d] }] as DraftPackage[]);
  qaMock.mockResolvedValue({ passed: [d], flagged: [], revisionRequests: [], summary: 'ok' } as QaResult);
  reviewOneMock.mockResolvedValue({ lead, drafts: [d], ticketId: lead.ticketId ?? null, approved, pmReason, pmConcerns: [] } as ReviewedLead);
  return d;
}

beforeEach(() => {
  upsertDraftMock.mockReset().mockResolvedValue({ id: 'd1', gmailDraftId: null });
  setContactStatusMock.mockReset().mockResolvedValue(undefined);
  draftMock.mockReset();
  qaMock.mockReset();
  reviewOneMock.mockReset();
});

describe('runLeadChain — persists per-lead before returning', () => {
  it('an approved lead has its passed draft persisted DURING the chain (not deferred to an end-of-run batch)', async () => {
    const lead = makeQualifiedLead({ contactUuid: 'cu_1', ticketId: 'GTM-1' });
    stageChain(lead, true, 'approved');

    const outcome = await runLeadChain(makeRunContext({ runId: 'run_1' }), lead, emptyEnrichResult(), {} as Coordinator);

    expect(outcome.reviewed?.approved).toBe(true);
    expect(upsertDraftMock).toHaveBeenCalledTimes(1);
    expect(upsertDraftMock.mock.calls[0]![0]).toMatchObject({ contact_id: 'cu_1', run_id: 'run_1', review_status: 'approved', send_status: 'not_sent' });
    expect(setContactStatusMock).not.toHaveBeenCalled(); // Stage owns approved → ready_for_review
  });

  it('a PM-held lead persists its draft (held) AND records the contact hold, all within the chain', async () => {
    const lead = makeQualifiedLead({ contactUuid: 'cu_2', ticketId: 'GTM-2' });
    stageChain(lead, false, 'off-brand');

    const outcome = await runLeadChain(makeRunContext(), lead, emptyEnrichResult(), {} as Coordinator);

    expect(outcome.reviewed?.approved).toBe(false);
    expect(upsertDraftMock.mock.calls[0]![0]).toMatchObject({ review_status: 'held', send_status: 'not_sent' });
    expect(setContactStatusMock).toHaveBeenCalledWith(lead.contact.apolloContactId, 'held', 'off-brand');
  });

  it('a persist failure inside the chain is swallowed — runLeadChain still returns the computed outcome', async () => {
    const lead = makeQualifiedLead({ contactUuid: 'cu_3' });
    stageChain(lead, true, 'approved');
    upsertDraftMock.mockReset().mockRejectedValue(new Error('supabase down'));

    const ctx = makeRunContext();
    const outcome = await runLeadChain(ctx, lead, emptyEnrichResult(), {} as Coordinator);

    expect(outcome.reviewed?.approved).toBe(true); // chain result intact despite the persist failure
    expect(ctx.runLog.some((g) => /draft persist failed/.test(g.message))).toBe(true);
  });
});
