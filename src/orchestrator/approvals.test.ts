// Phase-B Gmail-draft staging: the approve→draft path NEVER sends, never spends in B, and is idempotent.
//
// Tests the two extracted helpers (resolveRecipientEmail, stageApprovedDraftsToGmail) with every
// integration mocked — no Supabase, Gmail, or Apollo call leaves the process.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mEnact } = vi.hoisted(() => ({ mEnact: vi.fn() }));
vi.mock('../integrations/supabase', () => ({
  getApprovedEmailDraftsForContact: vi.fn(),
  hasDeliveredTouch1Email: vi.fn(),
  setDraftGmailDraftId: vi.fn(),
  setDraftGmailThreadId: vi.fn(),
  setContactRevealedIdentity: vi.fn(),
  getContactDossier: vi.fn(),
  getContactByLinearIssueId: vi.fn(),
  getDispositionContext: vi.fn(),
  setApprovalForContact: vi.fn(),
  // CreditAccountant (real) imports these from supabase; provide inert stubs in case reserve() is hit.
  getMonthlyCreditsSpent: vi.fn().mockResolvedValue(0),
  recordCreditSpend: vi.fn().mockResolvedValue(undefined),
  // Cap accounting — the dual-window staging budget (≤7d ∧ ≤per-day) + per-draft debit.
  getEmailStagingBudget: vi.fn(),
  recordStagedEmail: vi.fn(),
  // Duplicate-Touch-1 backstop: null (no campaign) by default so a fresh contact stages normally.
  getCampaignState: vi.fn().mockResolvedValue(null),
}));
vi.mock('../integrations/gmail', () => ({ createDraft: vi.fn() }));
vi.mock('../integrations/apollo', () => ({ enrichEmail: vi.fn() }));
vi.mock('./disposition-enact', () => ({ enactDisposition: mEnact }));

import { resolveRecipientEmail, stageApprovedDraftsToGmail, dispositionGestureFor, reconcileDispositions } from './approvals';
import { getContactByLinearIssueId, getDispositionContext, getCampaignState } from '../integrations/supabase';
import { getApprovedEmailDraftsForContact, hasDeliveredTouch1Email, setDraftGmailDraftId, setDraftGmailThreadId, setContactRevealedIdentity, recordCreditSpend, getEmailStagingBudget, recordStagedEmail } from '../integrations/supabase';
import { createDraft } from '../integrations/gmail';
import { enrichEmail } from '../integrations/apollo';
import { CreditAccountant } from '../agents/credit-accountant';
import { loadConfig, type Config } from '../config';

const mockGetDrafts = getApprovedEmailDraftsForContact as unknown as ReturnType<typeof vi.fn>;
const mockDelivered = hasDeliveredTouch1Email as unknown as ReturnType<typeof vi.fn>;
const mockSetGmailId = setDraftGmailDraftId as unknown as ReturnType<typeof vi.fn>;
const mockSetThread = setDraftGmailThreadId as unknown as ReturnType<typeof vi.fn>;
const mockCreateDraft = createDraft as unknown as ReturnType<typeof vi.fn>;
const mockEnrich = enrichEmail as unknown as ReturnType<typeof vi.fn>;
const mockSetRevealed = setContactRevealedIdentity as unknown as ReturnType<typeof vi.fn>;
const mockRecordSpend = recordCreditSpend as unknown as ReturnType<typeof vi.fn>;
const mockStaging = getEmailStagingBudget as unknown as ReturnType<typeof vi.fn>;
const mockRecordStaged = recordStagedEmail as unknown as ReturnType<typeof vi.fn>;
const mockGetState = getCampaignState as unknown as ReturnType<typeof vi.fn>;

type Contact = { id: string; apolloContactId: string | null; name: string | null; status: string; workEmail: string | null; emailBouncedAt: string | null };
const makeContact = (o: Partial<Contact> = {}): Contact => ({
  id: 'c1', apolloContactId: 'apc1', name: 'Sam', status: 'approved', workEmail: 'sam@example.com', emailBouncedAt: null, ...o,
});
const cfg = (phase: 'A' | 'B' | 'C'): Config => ({ ...loadConfig(), rolloutPhase: phase });
const noSpend = () => new CreditAccountant(null, 0, 0); // run budget 0 → every reserve is denied
const withBudget = () => new CreditAccountant(null, 200, 2500); // real ceilings; getMonthlyCreditsSpent mocked → 0
const draftRow = (o: Partial<{ id: string; subject: string | null; body: string; gmailDraftId: string | null; variantId: string | null }> = {}) => ({
  id: 'd1', subject: 'Hello', body: 'Body', gmailDraftId: null, variantId: null, ...o,
});

beforeEach(() => {
  mockGetDrafts.mockReset();
  mockDelivered.mockReset().mockResolvedValue(false); // default: Touch-1 not yet in the mailbox
  mockSetGmailId.mockReset().mockResolvedValue(undefined);
  mockSetThread.mockReset().mockResolvedValue(undefined);
  mockCreateDraft.mockReset();
  mockEnrich.mockReset();
  mockSetRevealed.mockReset().mockResolvedValue(undefined);
  mockRecordSpend.mockReset().mockResolvedValue(undefined);
  mockStaging.mockReset().mockResolvedValue(10); // dual-cap staging budget wide open by default
  mockRecordStaged.mockReset().mockResolvedValue({ id: 'se1' });
  mockGetState.mockReset().mockResolvedValue(null); // no existing campaign → fresh Touch-1 stages normally
});

describe('resolveRecipientEmail — no spend in Phase B (rollout ladder)', () => {
  it('returns the already-revealed work_email without revealing (no Apollo call)', async () => {
    const gaps: string[] = [];
    const to = await resolveRecipientEmail(makeContact({ workEmail: 'known@example.com' }), cfg('B'), noSpend(), gaps);
    expect(to).toBe('known@example.com');
    expect(mockEnrich).not.toHaveBeenCalled();
    expect(gaps).toEqual([]);
  });

  it('Phase B with no work_email: returns null, logs the Phase-C gap, never reveals', async () => {
    const gaps: string[] = [];
    const to = await resolveRecipientEmail(makeContact({ workEmail: null }), cfg('B'), noSpend(), gaps);
    expect(to).toBeNull();
    expect(mockEnrich).not.toHaveBeenCalled();
    expect(gaps.join(' ')).toMatch(/Phase C/);
  });

  it('Phase C with no work_email and no Apollo id: returns null, no reveal attempt', async () => {
    const gaps: string[] = [];
    const to = await resolveRecipientEmail(makeContact({ workEmail: null, apolloContactId: null }), cfg('C'), noSpend(), gaps);
    expect(to).toBeNull();
    expect(mockEnrich).not.toHaveBeenCalled();
    expect(gaps.length).toBeGreaterThan(0);
  });

  // Migration 0021 — a bounced address is refused even when known, and never re-revealed in Phase C.
  it('a bounced work_email is refused: returns null with a bounce gap (no staging to a dead address)', async () => {
    const gaps: string[] = [];
    const to = await resolveRecipientEmail(makeContact({ emailBouncedAt: '2026-07-01T08:00:00Z' }), cfg('B'), noSpend(), gaps);
    expect(to).toBeNull();
    expect(gaps.join(' ')).toMatch(/bounced on 2026-07-01/i);
  });

  it('Phase C + bounced: no Apollo credit is burned re-revealing the same dead address', async () => {
    const gaps: string[] = [];
    const to = await resolveRecipientEmail(makeContact({ workEmail: null, apolloContactId: 'apc9', emailBouncedAt: '2026-07-01T08:00:00Z' }), cfg('C'), withBudget(), gaps);
    expect(to).toBeNull();
    expect(mockEnrich).not.toHaveBeenCalled();
    expect(gaps.join(' ')).toMatch(/bounced/i);
  });
});

describe('stageApprovedDraftsToGmail — drafts only, idempotent, degrades to gaps', () => {
  it('stages a pending approved draft as a Gmail draft, records its id, then persists the thread id (never sends)', async () => {
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'd1', subject: 'Hi', body: 'Body', gmailDraftId: null })]);
    mockCreateDraft.mockResolvedValue({ gmailDraftId: 'g_1', gmailThreadId: 't_1' });
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(1);
    expect(mockCreateDraft).toHaveBeenCalledTimes(1);
    expect(mockCreateDraft).toHaveBeenCalledWith({ to: 'sam@example.com', subject: 'Hi', body: 'Body' });
    expect(mockSetGmailId).toHaveBeenCalledWith('d1', 'g_1'); // CRITICAL persist — draft id only (gap-immune)
    expect(mockSetThread).toHaveBeenCalledWith('d1', 't_1'); // thread id persisted separately for reply matching
  });

  it('a thread-id persist failure (e.g. 0012 column not yet applied) still fully stages the draft, with a gap (no orphan)', async () => {
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'd1' })]);
    mockCreateDraft.mockResolvedValue({ gmailDraftId: 'g_1', gmailThreadId: 't_1' });
    mockSetThread.mockRejectedValue(new Error('column "gmail_thread_id" does not exist'));
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(1); // draft id persisted + cap debited BEFORE the thread write ⇒ no orphan/duplicate
    expect(mockSetGmailId).toHaveBeenCalledWith('d1', 'g_1');
    expect(mockRecordStaged).toHaveBeenCalledTimes(1);
    expect(res.gaps.join(' ')).toMatch(/thread-id persist failed/i);
  });

  it('is idempotent: a draft already carrying a gmail_draft_id is not re-staged', async () => {
    mockGetDrafts.mockResolvedValue([draftRow({ gmailDraftId: 'already' })]);
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(0);
    expect(mockCreateDraft).not.toHaveBeenCalled();
  });

  it('foot-gun: a leftover A/B alternate is NOT staged when the Touch-1 primary already reached the mailbox', async () => {
    // The sent variant-A has dropped out of the approved_to_send set; only the never-staged variant-B remains.
    // Without the delivered-Touch-1 guard, B would look like a fresh primary and mint a SECOND Touch-1 to an
    // already-contacted person. hasDeliveredTouch1Email=true suppresses it → B surfaces as an alternate only.
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'dB', variantId: 'B', subject: 'B subj', body: 'b', gmailDraftId: null })]);
    mockDelivered.mockResolvedValue(true);
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(0);
    expect(mockCreateDraft).not.toHaveBeenCalled();
    expect(res.staged).toBe(true); // the Touch-1 IS in the mailbox (via the sent/staged sibling)
    expect(res.alternates.map((a) => a.variantId)).toEqual(['B']); // B kept as an alternate, never staged
  });

  it('the delivered-Touch-1 check failing HOLDS staging (fail-closed) rather than risk a duplicate', async () => {
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'dB', variantId: 'B', subject: 'B subj', body: 'b' })]);
    mockDelivered.mockRejectedValue(new Error('db down'));
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(0);
    expect(mockCreateDraft).not.toHaveBeenCalled();
    expect(res.gaps.join(' ')).toMatch(/delivered-Touch-1 check failed/);
  });

  it('createDraft failure degrades to a gap and does not throw', async () => {
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'd9' })]);
    mockCreateDraft.mockRejectedValue(new Error('gmail 500'));
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(0);
    expect(res.gaps.join(' ')).toMatch(/Gmail draft create failed/);
  });

  it('a fetch failure degrades to a gap (no throw)', async () => {
    mockGetDrafts.mockRejectedValue(new Error('db down'));
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(0);
    expect(res.gaps.join(' ')).toMatch(/approved-draft fetch failed/);
    expect(mockCreateDraft).not.toHaveBeenCalled();
  });

  it('a draft with no subject is skipped with a gap (no Gmail draft created)', async () => {
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'd5', subject: null })]);
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(0);
    expect(mockCreateDraft).not.toHaveBeenCalled();
    expect(res.gaps.join(' ')).toMatch(/no subject/);
  });

  it('if the lowest-variant_id primary has NO subject, its subject-bearing sibling stages instead (never strands the lead)', async () => {
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'dA', variantId: 'A', subject: null, body: 'a' }), draftRow({ id: 'dB', variantId: 'B', subject: 'B subj', body: 'b' })]);
    mockCreateDraft.mockResolvedValue({ gmailDraftId: 'gdB' });
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(1);
    expect(res.staged).toBe(true);
    expect(mockSetGmailId).toHaveBeenCalledWith('dB', 'gdB'); // B staged because A had no subject — lead not stranded
  });
});

// `staged` gates the move to the 'Staged' Linear state + the CRM lifecycle start — so it must be TRUE only
// when the contact has ≥1 email draft and ALL are in Gmail, and FALSE for social-only / partial / no-email.
describe('stageApprovedDraftsToGmail — `staged` gate (drives the Staged transition + lifecycle start)', () => {
  it('no email drafts (social-only contact) → staged=false, noEmailDrafts=true (caller does the social move)', async () => {
    mockGetDrafts.mockResolvedValue([]);
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.staged).toBe(false);
    expect(res.noEmailDrafts).toBe(true);
    expect(res.created).toBe(0);
  });

  it('all drafts already in Gmail (idempotent re-run) → staged=true, created=0', async () => {
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'd1', gmailDraftId: 'gd1' }), draftRow({ id: 'd2', gmailDraftId: 'gd2' })]);
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.staged).toBe(true);
    expect(res.created).toBe(0);
    expect(mockCreateDraft).not.toHaveBeenCalled();
  });

  it('when one variant is ALREADY staged, the other is NOT added (stays an alternate — the dedup guard)', async () => {
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'dA', variantId: 'A', gmailDraftId: 'gA' }), draftRow({ id: 'dB', variantId: 'B', gmailDraftId: null, subject: 'B', body: 'b' })]);
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(0);
    expect(mockCreateDraft).not.toHaveBeenCalled(); // never adds a second Gmail draft to the same person
    expect(res.staged).toBe(true); // a variant is already in Gmail → the lead is staged
    expect(res.alternates).toEqual([{ variantId: 'B', subject: 'B', body: 'b' }]);
  });

  it('stages ONE variant (the primary) and surfaces the other as an alternate (one email per person)', async () => {
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'd1', variantId: 'A', subject: 'Angle A', body: 'A body' }), draftRow({ id: 'd2', variantId: 'B', subject: 'Angle B', body: 'B body' })]);
    mockCreateDraft.mockResolvedValue({ gmailDraftId: 'gd1' });
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(1); // only ONE Gmail draft — not both
    expect(res.staged).toBe(true);
    expect(res.noEmailDrafts).toBe(false);
    expect(mockCreateDraft).toHaveBeenCalledTimes(1);
    expect(mockCreateDraft).toHaveBeenCalledWith({ to: 'sam@example.com', subject: 'Angle A', body: 'A body' }); // primary = lowest variant_id (A)
    expect(res.alternates).toEqual([{ variantId: 'B', subject: 'Angle B', body: 'B body' }]); // the other angle, not staged
  });

  it('the primary is the LOWEST variant_id regardless of input order; the other is the alternate', async () => {
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'dB', variantId: 'B', subject: 'B', body: 'b' }), draftRow({ id: 'dA', variantId: 'A', subject: 'A', body: 'a' })]);
    mockCreateDraft.mockResolvedValue({ gmailDraftId: 'gdA' });
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(mockCreateDraft).toHaveBeenCalledTimes(1);
    expect(mockSetGmailId).toHaveBeenCalledWith('dA', 'gdA'); // A staged, not B
    expect(res.alternates).toEqual([{ variantId: 'B', subject: 'B', body: 'b' }]);
    expect(res.created).toBe(1);
  });

  it('no work_email in Phase B → staged=false (skipped before any createDraft)', async () => {
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'd1' })]);
    const res = await stageApprovedDraftsToGmail(makeContact({ workEmail: null }), cfg('B'), noSpend());
    expect(res.staged).toBe(false);
    expect(mockCreateDraft).not.toHaveBeenCalled();
  });
});

// The rolling-7d email cap binds HERE: every staged draft is debited to sent_emails
// and a fresh getRollingEmailCount(7) hard-gates staging. Over-cap drafts are HELD (staged=false), not dropped.
describe('stageApprovedDraftsToGmail — rolling-7d cap is a hard pre-stage gate', () => {
  it('debits each staged draft to the cap ledger (sent_emails) with its gmail_draft_id + variant_id', async () => {
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'd1', subject: 'Hi', body: 'Body', gmailDraftId: null, variantId: 'A' })]);
    mockCreateDraft.mockResolvedValue({ gmailDraftId: 'g_1' });
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(1);
    expect(mockRecordStaged).toHaveBeenCalledTimes(1);
    expect(mockRecordStaged).toHaveBeenCalledWith(
      expect.objectContaining({ contact_id: 'c1', gmail_draft_id: 'g_1', status: 'staged', variant_id: 'A' }),
    );
  });

  it('gates on the dual-cap staging budget with the configured ≤7d + ≤per-day caps', async () => {
    const c = cfg('B');
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'd1', subject: 'Hi', body: 'Body', gmailDraftId: null })]);
    mockCreateDraft.mockResolvedValue({ gmailDraftId: 'g_1' });
    await stageApprovedDraftsToGmail(makeContact(), c, noSpend());
    expect(mockStaging).toHaveBeenCalledWith(c.emailCapPerRolling7Days, c.emailDraftsPerDayMax, c.emailStagingCapEnabled);
  });

  it('cap already full → stages nothing, never calls createDraft, holds with a gap', async () => {
    const c = cfg('B');
    mockStaging.mockResolvedValue(0); // budget 0
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'd1' })]);
    const res = await stageApprovedDraftsToGmail(makeContact(), c, noSpend());
    expect(res.created).toBe(0);
    expect(res.staged).toBe(false);
    expect(mockCreateDraft).not.toHaveBeenCalled();
    expect(mockRecordStaged).not.toHaveBeenCalled();
    expect(res.gaps.join(' ')).toMatch(/cap reached/i);
  });

  it('a budget of 1 fully stages the single primary variant (the alternate never needed a slot)', async () => {
    const c = cfg('B');
    mockStaging.mockResolvedValue(1); // budget 1
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'd1', variantId: 'A' }), draftRow({ id: 'd2', variantId: 'B' })]);
    mockCreateDraft.mockResolvedValue({ gmailDraftId: 'g_1' });
    const res = await stageApprovedDraftsToGmail(makeContact(), c, noSpend());
    expect(res.created).toBe(1);
    expect(res.staged).toBe(true); // the one-email-per-person primary is staged → the lead is ready
    expect(mockCreateDraft).toHaveBeenCalledTimes(1);
    expect(mockRecordStaged).toHaveBeenCalledTimes(1);
    expect(res.alternates).toHaveLength(1); // the other angle is surfaced on the card, not staged
  });

  it('cap read fails → fail-closed: stages nothing, never calls createDraft, logs a gap', async () => {
    mockStaging.mockRejectedValue(new Error('db down'));
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'd1' })]);
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(0);
    expect(mockCreateDraft).not.toHaveBeenCalled();
    expect(res.gaps.join(' ')).toMatch(/fail-closed/i);
  });

  it('ledger write fails → the draft is still staged (created counts), with a gap', async () => {
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'd1' })]);
    mockCreateDraft.mockResolvedValue({ gmailDraftId: 'g_1', gmailThreadId: 't_1' });
    mockRecordStaged.mockRejectedValue(new Error('insert failed'));
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(1); // Gmail draft exists — we do NOT unwind it
    expect(mockSetGmailId).toHaveBeenCalledWith('d1', 'g_1');
    expect(res.gaps.join(' ')).toMatch(/ledger write failed/i);
  });

  it('cap full in Phase C → gate precedes the reveal: no Apollo credit is spent (enrichEmail not called)', async () => {
    const c = cfg('C');
    mockStaging.mockResolvedValue(0); // budget 0
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'd1' })]);
    const res = await stageApprovedDraftsToGmail(makeContact({ workEmail: null, apolloContactId: 'apc9' }), c, withBudget());
    expect(res.created).toBe(0);
    expect(mockEnrich).not.toHaveBeenCalled(); // the cap binds BEFORE any reveal spend
  });

  // Duplicate-Touch-1 backstop: a contact already In Sequence must not get a second Touch-1 minted.
  it('a contact already in sequence (campaign touch>0) is NOT re-staged — skips before the drafts fetch', async () => {
    mockGetState.mockResolvedValue({ status: 'active', touchNumber: 1, maxTouches: 3, hooksUsed: [], nextTouchDueAt: null });
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(0);
    expect(res.staged).toBe(false);
    expect(res.noEmailDrafts).toBe(false); // NOT treated as social-only (the card is not moved to Staged)
    expect(mockGetDrafts).not.toHaveBeenCalled(); // guard fires before any draft/cap work
    expect(mockCreateDraft).not.toHaveBeenCalled();
    expect(res.gaps.join(' ')).toMatch(/already in sequence/i);
  });

  it('a freshly re-engaged contact (campaign touch 0) still stages its new Touch-1 — even though the PREVIOUS cycle sent one', async () => {
    mockGetState.mockResolvedValue({ status: 'active', touchNumber: 0, maxTouches: 3, hooksUsed: [], nextTouchDueAt: null });
    // the previous cycle's Touch-1 was sent → the drafts-axis check would say "delivered"; the re-engage
    // reset (touch 0) must override it, or every re-engagement strands at staging forever
    mockDelivered.mockResolvedValue(true);
    mockGetDrafts.mockResolvedValue([draftRow({ id: 'd1' })]);
    mockCreateDraft.mockResolvedValue({ gmailDraftId: 'g_1' });
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(1);
    expect(res.staged).toBe(true);
    expect(mockDelivered).not.toHaveBeenCalled(); // the stale previous-cycle signal is not even consulted
  });

  it('campaign-state read fails → fail-closed: stages nothing, never fetches drafts, logs a gap', async () => {
    mockGetState.mockRejectedValue(new Error('db down'));
    const res = await stageApprovedDraftsToGmail(makeContact(), cfg('B'), noSpend());
    expect(res.created).toBe(0);
    expect(mockGetDrafts).not.toHaveBeenCalled();
    expect(mockCreateDraft).not.toHaveBeenCalled();
    expect(res.gaps.join(' ')).toMatch(/campaign-state read failed/i);
  });
});

// Phase C on-demand reveal — the ONLY Apollo-credit-spending path in the approval flow. Pins the happy path
// (reveal → confirm the ledger → persist) AND the no-spend exits (cap-denied / no-match / failure all release).
describe('resolveRecipientEmail — Phase C reveal (the credit-spending path)', () => {
  it('missing email + match → reveals via Apollo (1 credit), confirms the ledger, persists email + un-masked name, returns it', async () => {
    const gaps: string[] = [];
    const acct = withBudget();
    mockEnrich.mockResolvedValue({ email: 'revealed@corp.example', fullName: 'Sam Carter', creditsSpent: 1 });

    const to = await resolveRecipientEmail(makeContact({ workEmail: null, apolloContactId: 'apc9' }), cfg('C'), acct, gaps);

    expect(to).toBe('revealed@corp.example');
    expect(mockEnrich).toHaveBeenCalledWith('apc9');
    expect(acct.spentThisRun).toBe(1); // confirmed → 1 credit counted
    expect(mockRecordSpend).toHaveBeenCalledWith(expect.objectContaining({ endpoint: 'people/match', credits: 1 }));
    // Persists the work_email AND the real full name (the operator-gated un-mask) from the same match.
    expect(mockSetRevealed).toHaveBeenCalledWith('c1', { workEmail: 'revealed@corp.example', fullName: 'Sam Carter' });
    expect(gaps).toEqual([]);
  });

  it('no match → releases the reservation (0 credits), no persist, logs a gap, returns null', async () => {
    const gaps: string[] = [];
    const acct = withBudget();
    mockEnrich.mockResolvedValue({ email: null, fullName: null, creditsSpent: 0 });

    const to = await resolveRecipientEmail(makeContact({ workEmail: null, apolloContactId: 'apc9' }), cfg('C'), acct, gaps);

    expect(to).toBeNull();
    expect(acct.spentThisRun).toBe(0); // released — no spend on a no-match
    expect(mockRecordSpend).not.toHaveBeenCalled();
    expect(mockSetRevealed).not.toHaveBeenCalled();
    expect(gaps.join(' ')).toMatch(/no match/i);
  });

  it('Apollo call throws → releases (0 credits), gap, returns null (never charges on a failed call)', async () => {
    const gaps: string[] = [];
    const acct = withBudget();
    mockEnrich.mockRejectedValue(new Error('apollo 500'));

    const to = await resolveRecipientEmail(makeContact({ workEmail: null, apolloContactId: 'apc9' }), cfg('C'), acct, gaps);

    expect(to).toBeNull();
    expect(acct.spentThisRun).toBe(0);
    expect(mockRecordSpend).not.toHaveBeenCalled();
    expect(gaps.join(' ')).toMatch(/reveal failed/i);
  });

  it('per-run cap exhausted → reserve denied, NO Apollo call, NO spend, gap, returns null', async () => {
    const gaps: string[] = [];
    const to = await resolveRecipientEmail(makeContact({ workEmail: null, apolloContactId: 'apc9' }), cfg('C'), noSpend(), gaps);

    expect(to).toBeNull();
    expect(mockEnrich).not.toHaveBeenCalled(); // gated BEFORE Apollo — the cap binds before any spend
    expect(gaps.join(' ')).toMatch(/denied/i);
  });
});

// The disposition gesture reader on an exhausted card. Comment (most intentional) > label; newest
// comment wins; an agent's own **PM —** post is never read as a gesture.
describe('dispositionGestureFor — the disp-* axis (comment > label, newest wins)', () => {
  const sig = (over: Partial<{ comments: { body: string; createdAt: string }[]; labels: { id: string; name: string }[] }> = {}) =>
    ({ id: 'iss_1', identifier: 'GTM-1', title: 't', stateName: 'In Sequence', labels: [], comments: [], ...over }) as unknown as Parameters<typeof dispositionGestureFor>[0];

  it('reads a disp-close label', () => {
    expect(dispositionGestureFor(sig({ labels: [{ id: 'l', name: 'disp-close' }] }))).toEqual({ kind: 'close' });
  });

  it('reads a disp-timeout label (no override → default window resolved downstream)', () => {
    expect(dispositionGestureFor(sig({ labels: [{ id: 'l', name: 'disp-timeout' }] }))).toEqual({ kind: 'timeout' });
  });

  it('a comment with an override beats a label, and the newest comment wins', () => {
    const g = dispositionGestureFor(sig({
      labels: [{ id: 'l', name: 'disp-close' }],
      comments: [
        { body: 'timeout 90d', createdAt: '2026-07-02T10:00:00Z' }, // newest
        { body: 'close', createdAt: '2026-07-01T10:00:00Z' },
      ],
    }));
    expect(g).toEqual({ kind: 'timeout', overrideDays: 90 });
  });

  it("never reads an agent's own **PM —** post as a gesture", () => {
    expect(dispositionGestureFor(sig({ comments: [{ body: '**PM — Timeout · nurturing** parked', createdAt: '2026-07-02T10:00:00Z' }] }))).toBeNull();
  });

  it('reads a disp-multithread label → multithread (the recycle gesture)', () => {
    expect(dispositionGestureFor(sig({ labels: [{ id: 'l', name: 'disp-multithread' }] }))).toEqual({ kind: 'multithread' });
  });

  it('a disp-close label beats a disp-multithread label (close is the more-final gesture)', () => {
    expect(dispositionGestureFor(sig({ labels: [{ id: 'l', name: 'disp-multithread' }, { id: 'l2', name: 'disp-close' }] }))).toEqual({ kind: 'close' });
  });

  it('a multi-thread COMMENT overrides a disp-timeout label (comment > label, for the recycle gesture too)', () => {
    const g = dispositionGestureFor(sig({
      labels: [{ id: 'l', name: 'disp-timeout' }],
      comments: [{ body: 'multi-thread — wrong seat', createdAt: '2026-07-02T10:00:00Z' }],
    }));
    expect(g).toEqual({ kind: 'multithread' });
  });

  // The cycle anchor: a disp-* COMMENT that predates the current cycle's surfacing time is ignored,
  // so a gesture that answered a PRIOR exhaustion cycle can't replay on the next one.
  it('sinceIso IGNORES a disp-* comment created before the current cycle surfacing (no stale-cycle replay)', () => {
    const g = dispositionGestureFor(
      sig({ comments: [{ body: 'disp-close', createdAt: '2026-06-01T00:00:00Z' }] }), // cycle-1 answer
      '2026-06-25T00:00:00Z', // cycle-2 surfaced later
    );
    expect(g).toBeNull();
  });

  it('sinceIso HONORS a disp-* comment created at/after the current cycle surfacing (a fresh answer)', () => {
    const g = dispositionGestureFor(
      sig({ comments: [{ body: 'disp-timeout', createdAt: '2026-06-26T00:00:00Z' }] }),
      '2026-06-25T00:00:00Z',
    );
    expect(g).toEqual({ kind: 'timeout' });
  });

  it('omitting sinceIso reads the newest gesture regardless of cycle (the exhaustive-scan callers)', () => {
    const g = dispositionGestureFor(sig({ comments: [{ body: 'disp-close', createdAt: '2020-01-01T00:00:00Z' }] }));
    expect(g).toEqual({ kind: 'close' });
  });
});

// The reconcileDispositions wiring (gesture → context → enact), with the DB readers + enactDisposition
// mocked. Pins the needs_disposition guard, the timeout-override clock wiring, the handled-id collection (so the
// approve/hold loop skips an enacted card), and the no-contact / wrong-status skips.
describe('reconcileDispositions — gesture → context → enact', () => {
  const mContact = getContactByLinearIssueId as unknown as ReturnType<typeof vi.fn>;
  const mCtx = getDispositionContext as unknown as ReturnType<typeof vi.fn>;
  const sig = (over: Partial<{ id: string; labels: { id: string; name: string }[]; comments: { body: string; createdAt: string }[] }> = {}) =>
    ({ id: 'iss_1', identifier: 'GTM-1', title: 't', stateName: 'In Sequence', labels: [], comments: [], ...over }) as unknown as Parameters<typeof reconcileDispositions>[0][number];
  const coord = {} as Parameters<typeof reconcileDispositions>[1];

  beforeEach(() => {
    mContact.mockReset();
    mCtx.mockReset();
    mEnact.mockReset().mockResolvedValue(true);
  });

  it('a disp-timeout 90d gesture on a needs_disposition card → enact(timeout, 90d clock); records it + marks the id handled', async () => {
    mContact.mockResolvedValue({ id: 'c1' });
    mCtx.mockResolvedValue({ contactId: 'c1', status: 'needs_disposition', tier: 'A', reEngageMonths: 1, account: 'Northwind Labs', linearIssueId: 'iss_1' });
    const handled = new Set<string>();
    const out = await reconcileDispositions([sig({ comments: [{ body: 'timeout 90d', createdAt: '2026-07-02T10:00:00Z' }] })], coord, '2026-06-26T00:00:00.000Z', [], handled);
    expect(out).toEqual([{ identifier: 'GTM-1', title: 't', kind: 'timeout' }]);
    expect(handled.has('iss_1')).toBe(true); // the approve/hold loop will skip it
    expect(mEnact).toHaveBeenCalledWith(coord, expect.objectContaining({ contactId: 'c1', kind: 'timeout', reEngageAtIso: '2026-09-24T00:00:00.000Z', reEngageMonths: 3 }), []);
  });

  it('a disp-close label → enact(close), no clock', async () => {
    mContact.mockResolvedValue({ id: 'c1' });
    mCtx.mockResolvedValue({ contactId: 'c1', status: 'needs_disposition', tier: 'A', reEngageMonths: 1, account: 'Northwind Labs', linearIssueId: 'iss_1' });
    await reconcileDispositions([sig({ labels: [{ id: 'l', name: 'disp-close' }] })], coord, '2026-06-26T00:00:00.000Z', [], new Set());
    expect(mEnact).toHaveBeenCalledWith(coord, expect.objectContaining({ kind: 'close', reEngageAtIso: null, reEngageMonths: null }), []);
  });

  it('a disp-multithread label → enact(multithread), no clock, passes the account for the recycle note; records it', async () => {
    mContact.mockResolvedValue({ id: 'c1' });
    mCtx.mockResolvedValue({ contactId: 'c1', status: 'needs_disposition', tier: 'A', reEngageMonths: 1, account: 'Northwind Labs', linearIssueId: 'iss_1' });
    const handled = new Set<string>();
    const out = await reconcileDispositions([sig({ labels: [{ id: 'l', name: 'disp-multithread' }] })], coord, '2026-06-26T00:00:00.000Z', [], handled);
    expect(out).toEqual([{ identifier: 'GTM-1', title: 't', kind: 'multithread' }]);
    expect(handled.has('iss_1')).toBe(true);
    expect(mEnact).toHaveBeenCalledWith(coord, expect.objectContaining({ kind: 'multithread', reEngageAtIso: null, reEngageMonths: null, account: 'Northwind Labs' }), []);
  });

  it('skips a card whose campaign is NOT needs_disposition (already resolved / still active) — enact NOT called', async () => {
    mContact.mockResolvedValue({ id: 'c1' });
    mCtx.mockResolvedValue({ contactId: 'c1', status: 'active', tier: 'A', reEngageMonths: null, account: null, linearIssueId: 'iss_1' });
    const out = await reconcileDispositions([sig({ labels: [{ id: 'l', name: 'disp-close' }] })], coord, '2026-06-26T00:00:00.000Z', [], new Set());
    expect(out).toEqual([]);
    expect(mEnact).not.toHaveBeenCalled();
  });

  it('skips a non-prospect card (no contact) and a card with no gesture', async () => {
    mContact.mockResolvedValue(null); // brief/intake/request ticket
    const handled = new Set<string>();
    const out = await reconcileDispositions(
      [sig({ id: 'iss_brief', labels: [{ id: 'l', name: 'disp-close' }] }), sig({ id: 'iss_2', comments: [{ body: 'approve', createdAt: '2026-07-02T10:00:00Z' }] })],
      coord, '2026-06-26T00:00:00.000Z', [], handled,
    );
    expect(out).toEqual([]);
    expect(mEnact).not.toHaveBeenCalled();
    expect(handled.size).toBe(0);
  });

  it('an enact CAS-miss (false) is not recorded and does not mark the id handled', async () => {
    mContact.mockResolvedValue({ id: 'c1' });
    mCtx.mockResolvedValue({ contactId: 'c1', status: 'needs_disposition', tier: 'A', reEngageMonths: 1, account: 'Northwind Labs', linearIssueId: 'iss_1' });
    mEnact.mockResolvedValue(false); // the grace beat the gesture
    const handled = new Set<string>();
    const out = await reconcileDispositions([sig({ labels: [{ id: 'l', name: 'disp-close' }] })], coord, '2026-06-26T00:00:00.000Z', [], handled);
    expect(out).toEqual([]);
    expect(handled.size).toBe(0);
  });

  // A disp-* COMMENT that predates the current cycle's surfacing is NOT enacted (it answered a
  // prior exhaustion cycle). A label present at read time WAS added for this cycle (surface/enact consume old
  // ones), so a fresh cycle's label still enacts.
  it('ignores a stale-cycle disp-* comment (createdAt < surfacedAtIso) — enact NOT called', async () => {
    mContact.mockResolvedValue({ id: 'c1' });
    mCtx.mockResolvedValue({ contactId: 'c1', status: 'needs_disposition', tier: 'A', reEngageMonths: 1, account: 'Northwind Labs', linearIssueId: 'iss_1', surfacedAtIso: '2026-06-25T00:00:00Z' });
    const out = await reconcileDispositions(
      [sig({ comments: [{ body: 'disp-close', createdAt: '2026-06-01T00:00:00Z' }] })], // cycle-1 comment, cycle-2 surfaced later
      coord, '2026-06-26T00:00:00.000Z', [], new Set(),
    );
    expect(out).toEqual([]);
    expect(mEnact).not.toHaveBeenCalled();
  });

  it('enacts a FRESH disp-* comment (createdAt >= surfacedAtIso) for this cycle', async () => {
    mContact.mockResolvedValue({ id: 'c1' });
    mCtx.mockResolvedValue({ contactId: 'c1', status: 'needs_disposition', tier: 'A', reEngageMonths: 1, account: 'Northwind Labs', linearIssueId: 'iss_1', surfacedAtIso: '2026-06-25T00:00:00Z' });
    const out = await reconcileDispositions(
      [sig({ comments: [{ body: 'disp-close', createdAt: '2026-06-26T00:00:00Z' }] })],
      coord, '2026-06-26T00:00:00.000Z', [], new Set(),
    );
    expect(out).toEqual([{ identifier: 'GTM-1', title: 't', kind: 'close' }]);
    expect(mEnact).toHaveBeenCalled();
  });
});
