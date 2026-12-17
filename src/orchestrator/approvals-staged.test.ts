// Staged-state wiring: once an approved contact's email drafts are staged to Gmail, the
// ticket moves OUT of the approval queue into 'Staged' (so the approved tag can't re-batch it), the label
// swaps approved→staged, and the CRM lifecycle funnel starts at 'drafted'. A NEW hold can still pull a
// staged ticket back. This pins that wiring in processApprovals with the Coordinator + integrations mocked.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const coord = {
  isEnabled: true,
  init: vi.fn(),
  listSignals: vi.fn(),
  transition: vi.fn(),
  setLabels: vi.fn(),
  labelId: vi.fn(),
  postWork: vi.fn(),
  comment: vi.fn(),
  clearHold: vi.fn(),
  gaps: [] as Array<{ phase: string; message: string }>,
};
vi.mock('./coordinator', () => ({ Coordinator: class { constructor() { return coord; } } }));
vi.mock('../guardrails/index', () => ({ assertAgentAuth: vi.fn() }));
vi.mock('../integrations/gmail', () => ({ createDraft: vi.fn() }));
vi.mock('../integrations/apollo', () => ({ enrichEmail: vi.fn() }));
vi.mock('../integrations/supabase', () => ({
  getContactByLinearIssueId: vi.fn(),
  setApprovalForContact: vi.fn(),
  getApprovedEmailDraftsForContact: vi.fn(),
  hasDeliveredTouch1Email: vi.fn().mockResolvedValue(false),
  countApprovedSocialDrafts: vi.fn(),
  getApprovedSocialDraftsForContact: vi.fn(),
  setDraftGmailDraftId: vi.fn(),
  setDraftGmailThreadId: vi.fn(),
  setContactRevealedIdentity: vi.fn(),
  getContactDossier: vi.fn(),
  updateAbLogOutcome: vi.fn(),
  advanceLifecycleStage: vi.fn(),
  getMonthlyCreditsSpent: vi.fn(),
  recordCreditSpend: vi.fn(),
  getEmailStagingBudget: vi.fn(),
  recordStagedEmail: vi.fn(),
  stopCampaign: vi.fn(),
  getCampaignState: vi.fn().mockResolvedValue(null),
}));

import { processApprovals, decisionFor, outcomeGestureFor, linkedinSentGestureFor, dispositionGestureFor } from './approvals';
import {
  getContactByLinearIssueId,
  setApprovalForContact,
  getApprovedEmailDraftsForContact,
  countApprovedSocialDrafts,
  getApprovedSocialDraftsForContact,
  getContactDossier,
  advanceLifecycleStage,
  getEmailStagingBudget,
  recordStagedEmail,
  stopCampaign,
  getCampaignState,
} from '../integrations/supabase';
import { createDraft } from '../integrations/gmail';
import { loadConfig, type Config } from '../config';

const m = {
  getContact: getContactByLinearIssueId as unknown as ReturnType<typeof vi.fn>,
  setApproval: setApprovalForContact as unknown as ReturnType<typeof vi.fn>,
  getDrafts: getApprovedEmailDraftsForContact as unknown as ReturnType<typeof vi.fn>,
  countSocial: countApprovedSocialDrafts as unknown as ReturnType<typeof vi.fn>,
  socialBodies: getApprovedSocialDraftsForContact as unknown as ReturnType<typeof vi.fn>,
  dossier: getContactDossier as unknown as ReturnType<typeof vi.fn>,
  advance: advanceLifecycleStage as unknown as ReturnType<typeof vi.fn>,
  createDraft: createDraft as unknown as ReturnType<typeof vi.fn>,
  staging: getEmailStagingBudget as unknown as ReturnType<typeof vi.fn>,
  recordStaged: recordStagedEmail as unknown as ReturnType<typeof vi.fn>,
  stopCampaign: stopCampaign as unknown as ReturnType<typeof vi.fn>,
  getState: getCampaignState as unknown as ReturnType<typeof vi.fn>,
};

const LABELS: Record<string, string> = { approved: 'lbl-approved', staged: 'lbl-staged', hold: 'lbl-hold' };
const cfgB = (): Config => ({ ...loadConfig(), rolloutPhase: 'B' });

const issue = (o: Partial<{ id: string; identifier: string; stateName: string; labels: Array<{ id: string; name: string }>; comments: Array<{ body: string; createdAt: string }> }> = {}) => ({
  id: o.id ?? 'i1',
  identifier: o.identifier ?? 'GTM-1',
  title: 'Northwind Labs — Sam',
  stateName: o.stateName ?? 'Approved',
  url: '',
  labels: o.labels ?? [{ id: 'lbl-approved', name: 'approved' }],
  comments: o.comments ?? [{ body: 'approve', createdAt: '2026-06-23T10:00:00Z' }],
});

const contact = (o: Partial<{ id: string; status: string; workEmail: string | null }> = {}) => ({
  id: o.id ?? 'c1',
  apolloContactId: 'apc1',
  name: 'Sam',
  status: o.status ?? 'ready_for_review',
  workEmail: o.workEmail === undefined ? 'sam@example.com' : o.workEmail,
});

beforeEach(() => {
  for (const fn of [coord.init, coord.listSignals, coord.transition, coord.setLabels, coord.labelId, coord.postWork, coord.comment, coord.clearHold]) fn.mockReset();
  coord.init.mockResolvedValue(undefined);
  coord.transition.mockResolvedValue(undefined);
  coord.setLabels.mockResolvedValue(true);
  coord.postWork.mockResolvedValue(true);
  coord.clearHold.mockResolvedValue(true);
  coord.labelId.mockImplementation((n: string) => LABELS[n]);
  coord.gaps = [];
  m.getContact.mockReset();
  m.setApproval.mockReset().mockResolvedValue(2);
  m.getDrafts.mockReset();
  m.countSocial.mockReset().mockResolvedValue(0);
  m.dossier.mockReset().mockResolvedValue({
    fullName: 'Sam Carter', workEmail: 'sam@example.com', title: 'VP Marketing', company: 'Northwind Labs',
    channel: 'email', hookId: 'new-leader', linkedinUrl: null,
  });
  m.advance.mockReset().mockResolvedValue(1);
  m.socialBodies.mockReset().mockResolvedValue([]);
  m.createDraft.mockReset().mockResolvedValue({ gmailDraftId: 'gd' });
  m.staging.mockReset().mockResolvedValue(10); // dual-cap staging budget wide open by default
  m.recordStaged.mockReset().mockResolvedValue({ id: 'se1' });
  m.stopCampaign.mockReset().mockResolvedValue(1);
  m.getState.mockReset().mockResolvedValue(null); // no existing campaign → fresh Touch-1 stages normally
});

describe('processApprovals — Staged transition + lifecycle start', () => {
  it('fresh approve, known email, email drafts → moves to Staged, swaps approved→staged, starts lifecycle at drafted', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([
      { id: 'd1', subject: 'S1', body: 'B1', gmailDraftId: null },
      { id: 'd2', subject: 'S2', body: 'B2', gmailDraftId: null },
    ]);

    await processApprovals(cfgB());

    expect(coord.transition).toHaveBeenCalledWith('i1', 'Staged');
    expect(coord.setLabels).toHaveBeenCalledWith('i1', ['lbl-staged']); // approved dropped, staged added
    expect(m.advance).toHaveBeenCalledWith('c1', 'drafted');
  });

  it('already in Staged + lingering approve gesture → skip-guard: no contact lookup, no re-stage, no lifecycle', async () => {
    coord.listSignals.mockResolvedValue([issue({ stateName: 'Staged', labels: [{ id: 'lbl-staged', name: 'staged' }] })]);

    await processApprovals(cfgB());

    expect(m.getContact).not.toHaveBeenCalled();
    expect(m.getDrafts).not.toHaveBeenCalled();
    expect(m.advance).not.toHaveBeenCalled();
    expect(coord.transition).not.toHaveBeenCalled();
  });

  it('Staged ticket + NEW hold → still processes (moves to Held), no staging/lifecycle', async () => {
    coord.listSignals.mockResolvedValue([
      issue({ stateName: 'Staged', labels: [{ id: 'lbl-staged', name: 'staged' }], comments: [{ body: 'hold — changed my mind', createdAt: '2026-06-23T11:00:00Z' }] }),
    ]);
    m.getContact.mockResolvedValue(contact({ status: 'approved' }));

    await processApprovals(cfgB());

    expect(m.setApproval).toHaveBeenCalledWith('c1', 'held', 'changed my mind');
    expect(coord.transition).toHaveBeenCalledWith('i1', 'Held');
    expect(m.stopCampaign).toHaveBeenCalledWith('c1', 'stopped_manual'); // a hold STOPS any live sequence
    expect(m.advance).not.toHaveBeenCalled();
    expect(coord.transition).not.toHaveBeenCalledWith('i1', 'Staged');
  });

  it('a hold on an In-Sequence (live) card → Held + STOPS the campaign (the gesture isn\'t dropped)', async () => {
    coord.listSignals.mockResolvedValue([
      issue({ stateName: 'In Sequence', labels: [{ id: 'lbl-staged', name: 'staged' }], comments: [{ body: 'hold — they asked us to pause', createdAt: '2026-06-25T11:00:00Z' }] }),
    ]);
    m.getContact.mockResolvedValue(contact({ status: 'approved' }));

    await processApprovals(cfgB());

    expect(coord.transition).toHaveBeenCalledWith('i1', 'Held');
    expect(m.stopCampaign).toHaveBeenCalledWith('c1', 'stopped_manual'); // the live sequence stops generating Touch-N
  });

  // A hold on a Timeout-PARKED card (in the Timeout column, DECIDABLE) must reach stopCampaign as a
  // manual stop, which terminates the parked row + clears re_engage_at so it never re-engages against the
  // operator's explicit hold. (The DB-layer test proves stopped_manual actually reaches status='timeout'.)
  it('a hold on a Timeout-parked card → Held + stopCampaign(stopped_manual) (won\'t re-engage later)', async () => {
    coord.listSignals.mockResolvedValue([
      issue({ stateName: 'Timeout', labels: [{ id: 'lbl-timeout', name: 'timeout' }], comments: [{ body: 'hold — dead account, stop for good', createdAt: '2026-06-30T11:00:00Z' }] }),
    ]);
    m.getContact.mockResolvedValue(contact({ status: 'approved' }));

    await processApprovals(cfgB());

    expect(coord.transition).toHaveBeenCalledWith('i1', 'Held');
    expect(m.stopCampaign).toHaveBeenCalledWith('c1', 'stopped_manual'); // reaches the parked row now (DB-layer fix)
  });

  it('social-only contact WITH approved social drafts → also moves to Staged + starts lifecycle (no Gmail step)', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([]); // no email drafts (LinkedIn/X lead)
    m.countSocial.mockResolvedValue(2); // …but it has 2 approved social drafts

    await processApprovals(cfgB());

    expect(coord.transition).toHaveBeenCalledWith('i1', 'Staged');
    expect(coord.setLabels).toHaveBeenCalledWith('i1', ['lbl-staged']);
    expect(m.advance).toHaveBeenCalledWith('c1', 'drafted');
    expect(m.createDraft).not.toHaveBeenCalled(); // never touches Gmail for a social lead
  });

  it('approved but ZERO drafts (no email, no social) → stays Approved, no Staged transition, no lifecycle', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([]);
    m.countSocial.mockResolvedValue(0); // nothing approved to send at all

    await processApprovals(cfgB());

    expect(coord.transition).not.toHaveBeenCalledWith('i1', 'Staged');
    expect(m.advance).not.toHaveBeenCalled();
  });

  it('posts the prospect dossier on approval — name, email, title/company, channel/hook', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([{ id: 'd1', subject: 'S1', body: 'B1', gmailDraftId: null }]);

    await processApprovals(cfgB());

    expect(m.dossier).toHaveBeenCalledWith('c1');
    const post = coord.postWork.mock.calls.find((c) => c[1] === 'Operator — APPROVED ✅');
    expect(post).toBeTruthy();
    const body = post![2] as string;
    expect(body).toContain('Sam Carter'); // un-masked name
    expect(body).toContain('sam@example.com'); // revealed email
    expect(body).toContain('Northwind Labs'); // company
    expect(body).toContain('new-leader'); // hook
  });

  it('surfaces the approved SOCIAL draft body + linkedin_url inline on approval', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([]); // social-only lead
    m.countSocial.mockResolvedValue(1);
    m.dossier.mockResolvedValue({
      fullName: 'Sam Carter', workEmail: null, title: 'VP Marketing', company: 'Northwind Labs',
      channel: 'linkedin', hookId: 'new-leader', linkedinUrl: 'https://linkedin.com/in/sam',
    });
    m.socialBodies.mockResolvedValue([{ id: 'd1', channel: 'linkedin', body: 'Hi Sam, loved your launch...' }]);

    await processApprovals(cfgB());

    const post = coord.postWork.mock.calls.find((c) => c[1] === 'Operator — APPROVED ✅');
    const body = post![2] as string;
    expect(body).toContain('Hi Sam, loved your launch...'); // copy-paste-ready social body
    expect(body).toContain('https://linkedin.com/in/sam'); // the profile to send on
  });

  it('dossier LinkedIn line is ALWAYS a link — derives a search when linkedin_url is null', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([{ id: 'd1', subject: 'S1', body: 'B1', gmailDraftId: null }]);
    m.dossier.mockResolvedValue({
      fullName: 'Sam Carter', workEmail: 'sam@example.com', title: 'VP Marketing', company: 'Northwind Labs',
      channel: 'email', hookId: 'new-leader', linkedinUrl: null,
    });

    await processApprovals(cfgB());

    const post = coord.postWork.mock.calls.find((c) => c[1] === 'Operator — APPROVED ✅');
    const body = post![2] as string;
    expect(body).toContain('[LinkedIn search](https://www.linkedin.com/search/results/people/?keywords=Sam%20Northwind%20Labs%20VP%20Marketing)');
  });

  it("already-approved lead that newly stages STILL gets the dossier (dossier on readyToStage, not just isNewDecision)", async () => {
    coord.listSignals.mockResolvedValue([issue({ stateName: 'Approved' })]);
    m.getContact.mockResolvedValue(contact({ status: 'approved' })); // isNewDecision = false (approved earlier)
    m.getDrafts.mockResolvedValue([{ id: 'd1', subject: 'S1', body: 'B1', gmailDraftId: null }]);

    await processApprovals(cfgB());

    expect(coord.transition).toHaveBeenCalledWith('i1', 'Staged'); // staged this run
    expect(coord.postWork.mock.calls.some((c) => c[1] === 'Operator — APPROVED ✅')).toBe(true); // dossier still posts
  });

  it('dossier post FAILS → ticket stays Approved (NOT Staged), so it self-heals on the next run', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([{ id: 'd1', subject: 'S1', body: 'B1', gmailDraftId: null }]);
    coord.postWork.mockRejectedValue(new Error('linear 500')); // the dossier comment fails to post

    await processApprovals(cfgB());

    // Gmail draft was created, but the ticket is NOT moved to Staged — so next run retries (no skip-guard strand).
    expect(coord.transition).not.toHaveBeenCalledWith('i1', 'Staged');
    expect(m.advance).not.toHaveBeenCalled();
  });

  it('stages ONE variant + posts the OTHER A/B angle on the card (one email per person)', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([
      { id: 'd1', subject: 'Angle A', body: 'A body', gmailDraftId: null, variantId: 'A' },
      { id: 'd2', subject: 'Angle B', body: 'B body', gmailDraftId: null, variantId: 'B' },
    ]);

    await processApprovals(cfgB());

    expect(m.createDraft).toHaveBeenCalledTimes(1); // only ONE Gmail draft for the person
    const alt = coord.postWork.mock.calls.find((c) => c[1] === 'PM — alternate A/B variant (not staged)');
    expect(alt).toBeTruthy();
    expect(alt![2] as string).toContain('Angle B'); // the un-staged angle is surfaced for a possible swap
    expect(coord.transition).toHaveBeenCalledWith('i1', 'Staged');
  });

  it('no alternate post when the contact has only ONE variant (nothing to surface)', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([{ id: 'd1', subject: 'S1', body: 'B1', gmailDraftId: null, variantId: 'A' }]);

    await processApprovals(cfgB());

    expect(coord.postWork.mock.calls.some((c) => c[1] === 'PM — alternate A/B variant (not staged)')).toBe(false);
  });

  // ── The LinkedIn send affordance: a SOCIAL-only staging has no Gmail step, so 'Staged' with an
  // empty Gmail box can read as "draft missing". The run that performs the social-staging transition
  // must post 'PM — ready to send on LinkedIn 📤' — the connect message + the `linkedin-sent` next step — and
  // NEVER re-post on an already-staged/re-scanned card (skip-guard) or fire for email/X-only leads. ──

  const LI_HEADING = 'PM — ready to send on LinkedIn 📤';
  const liPosts = () => coord.postWork.mock.calls.filter((c) => c[1] === LI_HEADING);
  const socialOnlyLead = () => {
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([]); // no email drafts (LinkedIn lead)
    m.countSocial.mockResolvedValue(2);
    m.socialBodies.mockResolvedValue([
      { id: 'd2', channel: 'linkedin', variantId: 'li-postaccept-v1', body: 'Thanks for connecting, Sam — quick idea...' },
      { id: 'd1', channel: 'linkedin', variantId: 'li-connect-v1', body: 'Hi Sam, saw the Northwind Labs launch news.' },
    ]);
  };

  it('social-only staging → posts the LinkedIn send affordance ONCE: both messages + linkedin-sent next step + post-accept note', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    socialOnlyLead();

    await processApprovals(cfgB());

    expect(coord.transition).toHaveBeenCalledWith('i1', 'Staged');
    expect(liPosts()).toHaveLength(1); // exactly once on the transition run
    const body = liPosts()[0]![2] as string;
    // Both send artifacts are ON the card, correctly labeled (the ids self-identify) and connect-first:
    expect(body).toContain('Hi Sam, saw the Northwind Labs launch news.');
    expect(body).toContain('Thanks for connecting, Sam — quick idea...');
    expect(body.indexOf('Connection request (send this first)')).toBeGreaterThan(-1);
    expect(body.indexOf('Connection request (send this first)')).toBeLessThan(body.indexOf('Post-accept message (send after they accept)'));
    expect(body).toContain('send this on LinkedIn, then add the `linkedin-sent` label'); // the explicit next step
    expect(body).toContain('starts the follow-up clock');
    expect(body).toContain('post-accept message lives on this card'); // the second artifact is flagged too
  });

  it('OPAQUE variant ids (the drafter is not told to write "connect") → both messages still post, NO guessed connect/post-accept labels', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([]);
    m.countSocial.mockResolvedValue(2);
    m.socialBodies.mockResolvedValue([
      { id: 'b7f2', channel: 'linkedin', variantId: 'B', body: 'Thanks for connecting, Sam — quick idea...' },
      { id: 'a391', channel: 'linkedin', variantId: 'A', body: 'Hi Sam, saw the Northwind Labs launch news.' },
    ]);

    await processApprovals(cfgB());

    expect(liPosts()).toHaveLength(1);
    const body = liPosts()[0]![2] as string;
    expect(body).toContain('Hi Sam, saw the Northwind Labs launch news.'); // nothing dropped …
    expect(body).toContain('Thanks for connecting, Sam — quick idea...');
    expect(body).toContain('Variant `A`'); // … and nothing mislabeled: neutral variant labels, no coin-flip
    expect(body).toContain('Variant `B`');
    expect(body).not.toContain('Connection request (send this first)');
    expect(body).not.toContain('Post-accept message (send after they accept)');
    expect(body).toContain('add the `linkedin-sent` label');
  });

  it('the affordance NEVER re-posts on the next scan of the now-Staged card (skip-guard = exactly once across runs)', async () => {
    socialOnlyLead();
    coord.listSignals.mockResolvedValueOnce([issue()]); // run 1: the transition run
    await processApprovals(cfgB());
    // run 2: the card is now Staged (+ the lingering approve gesture persists) — the skip-guard drops it.
    coord.listSignals.mockResolvedValueOnce([issue({ stateName: 'Staged', labels: [{ id: 'lbl-staged', name: 'staged' }] })]);
    await processApprovals(cfgB());

    expect(liPosts()).toHaveLength(1); // run 1 only
  });

  it('no affordance when the transition did NOT happen this run (dossier failed → card stays Approved, retries)', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    socialOnlyLead();
    coord.postWork.mockRejectedValue(new Error('linear 500')); // the dossier post fails → no Staged move

    await processApprovals(cfgB());

    expect(coord.transition).not.toHaveBeenCalledWith('i1', 'Staged');
    expect(liPosts()).toHaveLength(0);
  });

  it('no affordance for an EMAIL lead (its send artifact IS the Gmail draft)', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([{ id: 'd1', subject: 'S1', body: 'B1', gmailDraftId: null }]);

    await processApprovals(cfgB());

    expect(coord.transition).toHaveBeenCalledWith('i1', 'Staged');
    expect(liPosts()).toHaveLength(0);
  });

  it('no affordance for an X-only social lead (the linkedin-sent instruction would be wrong), but it still stages', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([]);
    m.countSocial.mockResolvedValue(1);
    m.socialBodies.mockResolvedValue([{ id: 'd1', channel: 'x', variantId: 'x-dm-v1', body: 'DM: hey Sam' }]);

    await processApprovals(cfgB());

    expect(coord.transition).toHaveBeenCalledWith('i1', 'Staged');
    expect(liPosts()).toHaveLength(0);
  });

  it('a single LinkedIn draft (no post-accept sibling) → affordance posts WITHOUT the post-accept note', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([]);
    m.countSocial.mockResolvedValue(1);
    m.socialBodies.mockResolvedValue([{ id: 'd1', channel: 'linkedin', variantId: 'li-connect-v1', body: 'Hi Sam, saw the Northwind Labs launch news.' }]);

    await processApprovals(cfgB());

    expect(liPosts()).toHaveLength(1);
    const body = liPosts()[0]![2] as string;
    expect(body).toContain('Hi Sam, saw the Northwind Labs launch news.');
    expect(body).not.toContain('post-accept'); // don't claim an artifact the card doesn't have
  });

  it('does NOT re-post the alternate on a re-normalize run (both variants already staged → created 0)', async () => {
    coord.listSignals.mockResolvedValue([issue({ stateName: 'Approved' })]);
    m.getContact.mockResolvedValue(contact({ status: 'approved' }));
    m.getDrafts.mockResolvedValue([
      { id: 'd1', subject: 'A', body: 'a', gmailDraftId: 'gd1', variantId: 'A' },
      { id: 'd2', subject: 'B', body: 'b', gmailDraftId: 'gd2', variantId: 'B' },
    ]);

    await processApprovals(cfgB());

    expect(m.createDraft).not.toHaveBeenCalled(); // nothing new to stage
    expect(coord.postWork.mock.calls.some((c) => c[1] === 'PM — alternate A/B variant (not staged)')).toBe(false); // no spam
  });
});

describe('decisionFor — the approve rule and the operator allowlist', () => {
  const sig = (o: { stateName?: string; labels?: Array<{ id: string; name: string }>; comments?: Array<{ body: string; createdAt: string }>; unattributedLabels?: string[]; approvedMove?: { attributed: boolean; reason?: string } }) =>
    ({
      ...issue({ stateName: o.stateName ?? 'Ready for Review', labels: o.labels ?? [], comments: o.comments ?? [] }),
      stateType: 'started',
      ...(o.unattributedLabels ? { unattributedLabels: o.unattributedLabels } : {}),
      ...(o.approvedMove ? { approvedMove: o.approvedMove } : {}),
    }) as never;

  it('a conditional "approve once …" is not an approval; an older plain approve still counts', () => {
    const d = decisionFor(sig({ comments: [
      { body: 'approve', createdAt: '2026-06-23T09:00:00Z' },
      { body: 'approve once you fix the subject', createdAt: '2026-06-23T10:00:00Z' },
    ] }));
    expect(d).toEqual({ decision: 'approve', via: 'comment', note: '' });
  });

  it('a conditional approve alone is no decision', () => {
    expect(decisionFor(sig({ comments: [{ body: 'approve once you fix the subject', createdAt: '2026-06-23T10:00:00Z' }] }))).toBeNull();
  });

  it('"approve — ship it" carries its note', () => {
    expect(decisionFor(sig({ comments: [{ body: 'approve — ship it', createdAt: '2026-06-23T10:00:00Z' }] })))
      .toEqual({ decision: 'approve', via: 'comment', note: 'ship it' });
  });

  it('with an allowlist, a move to Approved counts only when the coordinator attributed it; a board hold still counts', () => {
    expect(decisionFor(sig({ stateName: 'Approved' }), true)).toEqual({ unattributedApprove: true, reason: 'who moved it there was not checked' });
    expect(decisionFor(sig({ stateName: 'Approved', approvedMove: { attributed: false, reason: 'it was moved to Approved by someone not in GTM_OPERATOR_LINEAR_USERS' } }), true))
      .toEqual({ unattributedApprove: true, reason: 'it was moved to Approved by someone not in GTM_OPERATOR_LINEAR_USERS' });
    expect(decisionFor(sig({ stateName: 'Approved', approvedMove: { attributed: true } }), true)).toEqual({ decision: 'approve', via: 'state', note: '' });
    expect(decisionFor(sig({ stateName: 'Held' }), true)).toEqual({ decision: 'hold', via: 'state', note: '' });
    expect(decisionFor(sig({ labels: [{ id: 'lbl-hold', name: 'hold' }], unattributedLabels: [] }), true)).toEqual({ decision: 'hold', via: 'label', note: '' });
    expect(decisionFor(sig({ stateName: 'Approved' }), false)).toEqual({ decision: 'approve', via: 'state', note: '' });
  });

  it('with an allowlist, an `approved` label the coordinator attributed approves; one it marked does nothing', () => {
    const approved = [{ id: 'lbl-approved', name: 'approved' }];
    expect(decisionFor(sig({ labels: approved }), true)).toEqual({ decision: 'approve', via: 'label', note: '' });
    expect(decisionFor(sig({ stateName: 'Approved', labels: approved }), true)).toEqual({ decision: 'approve', via: 'label', note: '' });
    expect(decisionFor(sig({ stateName: 'Approved', labels: approved, approvedMove: { attributed: true } }), true)).toEqual({ decision: 'approve', via: 'state', note: '' });
    expect(decisionFor(sig({ labels: approved, unattributedLabels: ['approved'] }), true)).toBeNull();
    expect(decisionFor(sig({ stateName: 'Approved', labels: approved, unattributedLabels: ['approved'] }), true)).toMatchObject({ unattributedApprove: true });
  });

  it('with an allowlist, an approve comment (already scoped to listed authors) still approves', () => {
    expect(decisionFor(sig({ stateName: 'Approved', comments: [{ body: 'approve', createdAt: '2026-06-23T10:00:00Z' }] }), true))
      .toEqual({ decision: 'approve', via: 'comment', note: '' });
  });
});

describe('processApprovals — GTM_OPERATOR_LINEAR_USERS set', () => {
  const cfgOps = (): Config => ({ ...cfgB(), operatorLinearUsers: ['6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b'] });

  it('a card a stranger moved to Approved, with no operator comment or label, is not approved, and the run reports why', async () => {
    coord.listSignals.mockResolvedValue([{ ...issue({ comments: [], labels: [] }), approvedMove: { attributed: false, reason: 'it was moved to Approved by someone not in GTM_OPERATOR_LINEAR_USERS' } }]);
    m.getContact.mockResolvedValue(contact());

    const summary = await processApprovals(cfgOps());

    expect(m.setApproval).not.toHaveBeenCalled();
    expect(m.createDraft).not.toHaveBeenCalled();
    expect(coord.transition).not.toHaveBeenCalled();
    expect(summary.gaps.some((g) => /GTM-1\] in Approved but not acted on: it was moved to Approved by someone not in GTM_OPERATOR_LINEAR_USERS/.test(g))).toBe(true);
  });

  it('an `approved` label the coordinator could not attribute approves nothing', async () => {
    coord.listSignals.mockResolvedValue([{ ...issue({ comments: [], stateName: 'Ready for Review' }), unattributedLabels: ['approved'] }]);
    m.getContact.mockResolvedValue(contact());

    await processApprovals(cfgOps());

    expect(m.setApproval).not.toHaveBeenCalled();
    expect(m.createDraft).not.toHaveBeenCalled();
  });

  it('an `approved` label a listed operator added approves, with no comment', async () => {
    coord.listSignals.mockResolvedValue([issue({ comments: [], stateName: 'Ready for Review' })]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([{ id: 'd1', subject: 'S1', body: 'B1', gmailDraftId: null }]);

    await processApprovals(cfgOps());

    expect(m.setApproval).toHaveBeenCalledWith('c1', 'approved', null);
  });

  it('a card an operator moved to Approved approves, with no comment or label', async () => {
    coord.listSignals.mockResolvedValue([{ ...issue({ comments: [], labels: [] }), approvedMove: { attributed: true } }]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([{ id: 'd1', subject: 'S1', body: 'B1', gmailDraftId: null }]);

    await processApprovals(cfgOps());

    expect(m.setApproval).toHaveBeenCalledWith('c1', 'approved', null);
  });

  it('an approve comment from a listed operator still stages', async () => {
    coord.listSignals.mockResolvedValue([issue()]);
    m.getContact.mockResolvedValue(contact());
    m.getDrafts.mockResolvedValue([{ id: 'd1', subject: 'S1', body: 'B1', gmailDraftId: null }]);

    await processApprovals(cfgOps());

    expect(m.setApproval).toHaveBeenCalledWith('c1', 'approved', null);
    expect(coord.transition).toHaveBeenCalledWith('i1', 'Staged');
  });
});

describe('gesture readers skip operator labels the coordinator could not attribute', () => {
  const sig = (names: string[], unattributedLabels?: string[]) =>
    ({ ...issue({ labels: names.map((n) => ({ id: `lb_${n}`, name: n })), comments: [] }), stateType: 'started', ...(unattributedLabels ? { unattributedLabels } : {}) }) as never;

  it('outcome labels', () => {
    expect(outcomeGestureFor(sig(['meeting', 'positive']))).toBe('meeting');
    expect(outcomeGestureFor(sig(['meeting', 'positive'], ['meeting']))).toBe('positive');
    expect(outcomeGestureFor(sig(['positive'], ['positive']))).toBeNull();
  });

  it('the linkedin-sent label', () => {
    expect(linkedinSentGestureFor(sig(['linkedin-sent']))).toBe(true);
    expect(linkedinSentGestureFor(sig(['linkedin-sent'], ['linkedin-sent']))).toBe(false);
  });

  it('disposition labels', () => {
    expect(dispositionGestureFor(sig(['disp-close']))).toEqual({ kind: 'close' });
    expect(dispositionGestureFor(sig(['disp-close', 'disp-timeout'], ['disp-close']))).toEqual({ kind: 'timeout' });
    expect(dispositionGestureFor(sig(['disp-multithread'], ['disp-multithread']))).toBeNull();
  });
});
