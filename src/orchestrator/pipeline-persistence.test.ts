// Per-lead CRM persistence: persistOneLeadCrm writes ONE lead's drafts + held disposition the moment its
// chain finishes, so a mid-run death loses at most the in-flight lead — not the whole run's drafts. These
// tests pin the per-row behavior of the extracted persist step; integrations are mocked (nothing touches
// Supabase). The fact that runLeadChain calls this per-lead (not once over all outcomes) is in pipeline.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest';

// Partial mock: keep every real supabase export (so transitive importers don't get undefined names), spy
// only the two writers persistOneLeadCrm calls. supabase() creates its client lazily (on first call), so
// importActual is import-safe — no client is built and no env is required.
vi.mock('../integrations/supabase', async (importActual) => {
  const actual = await importActual<typeof import('../integrations/supabase')>();
  return { ...actual, upsertDraft: vi.fn(), setContactStatus: vi.fn() };
});

import { persistOneLeadCrm, type LeadOutcome } from './pipeline';
import { upsertDraft, setContactStatus } from '../integrations/supabase';
import { makeRunContext, makeQualifiedLead, makeCandidateContact } from '../testkit/fixtures';
import type { Draft, ReviewedLead, QualifiedLead } from '../pipeline/types';

const upsertDraftMock = vi.mocked(upsertDraft);
const setContactStatusMock = vi.mocked(setContactStatus);

function makeDraft(o: Partial<Draft> = {}): Draft {
  return {
    apolloContactId: 'apc_1',
    channel: 'email',
    hookId: 'new-leader',
    variantId: 'v1',
    isFollowup: false,
    subject: 'A quick idea for Northwind Labs',
    body: 'Hi Jordan — a CRM cleanup idea.',
    proofClaimsUsed: ['120+ B2B companies use Brightwater'],
    prospectSources: [{ claim: 'Northwind Labs hired a new VP of Marketing', url: 'https://example.com/northwind-new-vp' }],
    ...o,
  };
}

function makeOutcome(o: Partial<LeadOutcome> = {}): LeadOutcome {
  return {
    reviewed: null,
    heldAtQa: null,
    packages: [],
    lead: makeQualifiedLead({ contactUuid: 'cu_1', ticketId: 'GTM-1' }),
    qaPassed: [],
    qaFlagged: [],
    holdReason: null,
    ...o,
  };
}

const reviewedFor = (lead: QualifiedLead, approved: boolean, drafts: Draft[]): ReviewedLead => ({
  lead,
  drafts,
  ticketId: lead.ticketId ?? null,
  approved,
  pmReason: approved ? 'approved' : 'tone off-brand',
  pmConcerns: [],
});

beforeEach(() => {
  upsertDraftMock.mockReset().mockResolvedValue({ id: 'd_persisted', gmailDraftId: null });
  setContactStatusMock.mockReset().mockResolvedValue(undefined);
});

describe('persistOneLeadCrm — per-lead CRM write', () => {
  it('approved lead: persists each passed draft as approved/not_sent; no held-status write (Stage owns approved)', async () => {
    const ctx = makeRunContext({ runId: 'run_42' });
    const lead = makeQualifiedLead({ contactUuid: 'cu_1', ticketId: 'GTM-1' });
    const d = makeDraft();
    await persistOneLeadCrm(ctx, makeOutcome({ lead, reviewed: reviewedFor(lead, true, [d]), qaPassed: [d] }));

    expect(upsertDraftMock).toHaveBeenCalledTimes(1);
    expect(upsertDraftMock.mock.calls[0]![0]).toMatchObject({
      contact_id: 'cu_1',
      run_id: 'run_42',
      channel: 'email',
      variant_id: 'v1',
      qa_status: 'passed',
      review_status: 'approved',
      send_status: 'not_sent',
      is_followup: false,
      touch_number: 1, // migration 0013 — a Touch-1 persists touch_number=1 (≡ the old is_followup=false identity)
    });
    expect(setContactStatusMock).not.toHaveBeenCalled();
    expect(ctx.runLog).toHaveLength(0);
  });

  it('migration 0013 — a follow-up draft (is_followup=true) persists touch_number=2, never 1 (would clobber the Touch-1 row)', async () => {
    const ctx = makeRunContext();
    const lead = makeQualifiedLead({ contactUuid: 'cu_1' });
    const d = makeDraft({ isFollowup: true });
    await persistOneLeadCrm(ctx, makeOutcome({ lead, reviewed: reviewedFor(lead, true, [d]), qaPassed: [d] }));
    expect(upsertDraftMock.mock.calls[0]![0]).toMatchObject({ is_followup: true, touch_number: 2 });
  });

  it('every persisted draft is send_status=not_sent (migration 0010 CHECK-safe) for any disposition', async () => {
    const ctx = makeRunContext();
    const lead = makeQualifiedLead({ contactUuid: 'cu_1' });
    const passed = makeDraft({ variantId: 'v1' });
    const flagged = makeDraft({ variantId: 'v2' });
    await persistOneLeadCrm(
      ctx,
      makeOutcome({ lead, reviewed: reviewedFor(lead, false, [passed]), qaPassed: [passed], qaFlagged: [flagged], holdReason: 'tone' }),
    );
    expect(upsertDraftMock.mock.calls.length).toBeGreaterThan(0);
    for (const call of upsertDraftMock.mock.calls) {
      expect(call[0]).toMatchObject({ send_status: 'not_sent' });
    }
  });

  it('PM-held lead: passed drafts → review_status=held; sets contact held status with the reason', async () => {
    const ctx = makeRunContext();
    const lead = makeQualifiedLead({ contactUuid: 'cu_1' });
    const d = makeDraft();
    await persistOneLeadCrm(ctx, makeOutcome({ lead, reviewed: reviewedFor(lead, false, [d]), qaPassed: [d], holdReason: 'tone off-brand' }));

    expect(upsertDraftMock.mock.calls[0]![0]).toMatchObject({ qa_status: 'passed', review_status: 'held', send_status: 'not_sent' });
    expect(setContactStatusMock).toHaveBeenCalledWith(lead.contact.apolloContactId, 'held', 'tone off-brand');
  });

  it('flagged-only (QA-held) lead: drafts persist as flagged/pending AND the contact gets the held status', async () => {
    const ctx = makeRunContext();
    const lead = makeQualifiedLead({ contactUuid: 'cu_1' });
    const flagged = makeDraft({ variantId: 'v9' });
    await persistOneLeadCrm(ctx, makeOutcome({ lead, reviewed: reviewedFor(lead, false, []), qaFlagged: [flagged], holdReason: 'QA' }));

    expect(upsertDraftMock).toHaveBeenCalledTimes(1);
    expect(upsertDraftMock.mock.calls[0]![0]).toMatchObject({ qa_status: 'flagged', review_status: 'pending', send_status: 'not_sent' });
    // The !approved branch must also record the hold on the contact — not just the draft rows.
    expect(setContactStatusMock).toHaveBeenCalledWith(lead.contact.apolloContactId, 'held', 'QA');
  });

  it('passed wins over a same-identity flagged (dropClobberedFlagged): one upsert, qa_status=passed', async () => {
    const ctx = makeRunContext();
    const lead = makeQualifiedLead({ contactUuid: 'cu_1' });
    const d = makeDraft({ variantId: 'dup' }); // same draft identity present in BOTH lists
    await persistOneLeadCrm(
      ctx,
      makeOutcome({ lead, reviewed: reviewedFor(lead, true, [d]), qaPassed: [d], qaFlagged: [makeDraft({ variantId: 'dup' })] }),
    );
    expect(upsertDraftMock).toHaveBeenCalledTimes(1);
    expect(upsertDraftMock.mock.calls[0]![0]).toMatchObject({ qa_status: 'passed' });
  });

  it('no contactUuid + held: no DB writes; logs the un-recorded-hold gap (never silently lost)', async () => {
    const ctx = makeRunContext();
    const lead = makeQualifiedLead({ contactUuid: undefined });
    await persistOneLeadCrm(ctx, makeOutcome({ lead, reviewed: reviewedFor(lead, false, []), qaPassed: [makeDraft()], holdReason: 'tone' }));

    expect(upsertDraftMock).not.toHaveBeenCalled();
    expect(setContactStatusMock).not.toHaveBeenCalled();
    expect(ctx.runLog.some((g) => /held lead not recorded/.test(g.message))).toBe(true);
  });

  it('a draft persist failure is swallowed into a gap — never throws (the run keeps going)', async () => {
    const ctx = makeRunContext();
    const lead = makeQualifiedLead({ contactUuid: 'cu_1' });
    upsertDraftMock.mockReset().mockRejectedValueOnce(new Error('supabase 503')).mockResolvedValue({ id: 'd_persisted', gmailDraftId: null });
    await expect(
      persistOneLeadCrm(ctx, makeOutcome({ lead, reviewed: reviewedFor(lead, true, [makeDraft()]), qaPassed: [makeDraft()] })),
    ).resolves.toBeUndefined();
    expect(ctx.runLog.some((g) => /draft persist failed/.test(g.message))).toBe(true);
  });

  it('concurrent per-lead persists (mapPool overlap) for distinct contacts: each writes its own rows, no shared-state corruption', async () => {
    // Under mapPool the chains overlap, so persists run concurrently. Leads are unique by apolloContactId
    // (source dedup) ⇒ each writes a DISTINCT contact's rows; this pins that two overlapping persists don't
    // cross-contaminate (wrong contact_id) or corrupt the shared ctx.runLog.
    const ctx = makeRunContext();
    const leadA = makeQualifiedLead({ contactUuid: 'cu_A', contact: makeCandidateContact({ apolloContactId: 'apc_A', companyName: 'Northwind Labs' }) });
    const leadB = makeQualifiedLead({ contactUuid: 'cu_B', contact: makeCandidateContact({ apolloContactId: 'apc_B', companyName: 'Harbor Ledger' }) });
    await Promise.all([
      persistOneLeadCrm(ctx, makeOutcome({ lead: leadA, reviewed: reviewedFor(leadA, true, [makeDraft({ apolloContactId: 'apc_A' })]), qaPassed: [makeDraft({ apolloContactId: 'apc_A' })] })),
      persistOneLeadCrm(ctx, makeOutcome({ lead: leadB, reviewed: reviewedFor(leadB, false, [makeDraft({ apolloContactId: 'apc_B' })]), qaPassed: [makeDraft({ apolloContactId: 'apc_B' })], holdReason: 'tone' })),
    ]);

    const contactIds = upsertDraftMock.mock.calls.map((c) => String(c[0]!.contact_id)).sort();
    expect(contactIds).toEqual(['cu_A', 'cu_B']);
    // Only B (held) gets a status write; A (approved) does not. Concurrent runLog pushes stay coherent (0 gaps).
    expect(setContactStatusMock).toHaveBeenCalledTimes(1);
    expect(setContactStatusMock).toHaveBeenCalledWith('apc_B', 'held', 'tone');
    expect(ctx.runLog).toHaveLength(0);
  });
});
