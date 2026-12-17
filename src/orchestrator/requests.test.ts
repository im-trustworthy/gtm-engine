// processRequests close-out invariant: a `request` dropped ON a live LEAD card
// (Staged / In Sequence / Timeout / any lifecycle column) is fulfilled in place — the deliverable is
// posted + the `request` label stripped, but the card is NEVER yanked to 'Done'. Only a STANDALONE
// request ticket (outside the lead lifecycle, e.g. Backlog/Triage) closes to 'Done'. The agent SDK,
// Apollo, and Supabase are all mocked; the Coordinator is the REAL class with its methods spied (so the
// real REQUEST_LIFECYCLE_STATES export drives the predicate — no drift between the test and the code).

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../guardrails/index', () => ({ assertAgentAuth: vi.fn() }));
vi.mock('../agents/run-agent', () => ({ runAgent: vi.fn() }));
vi.mock('../agents/tool-allowlist', () => ({
  wiringFor: vi.fn(() => ({ tools: [], allowedToolNames: [], disallowedToolNames: [] })),
}));
vi.mock('../integrations/supabase', () => ({
  // requests.ts step roles
  listActiveDrafts: vi.fn().mockResolvedValue([]),
  getActiveDraftsForContact: vi.fn().mockResolvedValue([]),
  updateDraftContent: vi.fn().mockResolvedValue(undefined),
  getActivePlaybook: vi.fn().mockResolvedValue(null),
  getActiveLearnings: vi.fn().mockResolvedValue(null),
  getBoardSnapshot: vi.fn().mockResolvedValue([]),
  // revise_drafts QA gate: the thread before a follow-up touch, and recent run memory for QA's context
  getPriorTouches: vi.fn().mockResolvedValue([]),
  getRecentRunMemory: vi.fn().mockResolvedValue([]),
  // mistake-coaching path
  getContactByLinearIssueId: vi.fn().mockResolvedValue(null),
  appendLearningsWithRetry: vi.fn(),
  // GTM_PM_REVIEW_QUEUE — leadContext build (buildLeadContext)
  getContactCardContext: vi.fn().mockResolvedValue(null),
  // the real Coordinator module imports these (unused on the requests path, but the named exports must exist)
  getContactTicketId: vi.fn().mockResolvedValue(null),
  setContactTicketId: vi.fn().mockResolvedValue(undefined),
  // the real CreditAccountant pulls these (never reached — no Apollo spend in these tests)
  getMonthlyCreditsSpent: vi.fn().mockResolvedValue(0),
  recordCreditSpend: vi.fn().mockResolvedValue(undefined),
}));
// fetch_source seam — mock the integration module boundary (code-mediated reads).
vi.mock('../integrations/gmail', () => ({ googleConfigured: vi.fn(() => true), searchMessages: vi.fn(), getMessageBody: vi.fn() }));
vi.mock('../integrations/drive', () => ({ parseDriveFileId: vi.fn(() => null), readDriveLinkAsText: vi.fn() }));

import { processRequests } from './requests';
import { Coordinator, REQUEST_LIFECYCLE_STATES } from './coordinator';
import { runAgent } from '../agents/run-agent';
import { loadConfig, type Config } from '../config';
import type { LabeledIssue } from '../integrations/linear';
import { googleConfigured, searchMessages, getMessageBody } from '../integrations/gmail';
import { parseDriveFileId, readDriveLinkAsText } from '../integrations/drive';
import { getBoardSnapshot, getContactByLinearIssueId, getContactCardContext, getActiveLearnings, appendLearningsWithRetry, getActiveDraftsForContact, updateDraftContent, listActiveDrafts, getPriorTouches } from '../integrations/supabase';
import { operatorNote, recentOperatorComments, isBriefTicket, newAdoptGestures, applyConsolidationProposal, pmReviewQueueStats, qaBatches } from './requests';

const mRunAgent = runAgent as unknown as ReturnType<typeof vi.fn>;
const mGetContact = getContactByLinearIssueId as unknown as ReturnType<typeof vi.fn>;
const mGetLearnings = getActiveLearnings as unknown as ReturnType<typeof vi.fn>;
const mAppendRetry = appendLearningsWithRetry as unknown as ReturnType<typeof vi.fn>;
/** Learnings versions actually WRITTEN through the faithful appendLearningsWithRetry fake (build ≠ null). */
let writtenBuilds: Array<{ content: Record<string, unknown>; summary?: string; writtenBy?: string }> = [];
/** Faithful fake of the 0020 retry contract: read the freshest parent (the getActiveLearnings seed — the
 *  real impl reads latest-by-version, same thing for these tests), run build(parent) TWICE on the same
 *  parent — as a real CAS retry would — asserting both passes produce identical output (the purity contract
 *  every learnings build callback here must satisfy: logCoachingLesson AND applyAdoptGestures), then persist
 *  the second. Skip on null (idempotent dedup hit / everything-already-latched). */
const fakeAppendRetry = async (build: (p: { version: number; content: Record<string, unknown> } | null) => { content: Record<string, unknown>; summary?: string; writtenBy?: string } | null) => {
  const parent = await (getActiveLearnings as unknown as () => Promise<{ version: number; content: Record<string, unknown> } | null>)().catch(() => null);
  const first = build(parent);
  const second = build(parent); // CAS retry re-runs the callback on the re-read parent
  expect(JSON.stringify(second)).toBe(JSON.stringify(first)); // build callback must be pure/idempotent
  if (second === null) return { version: parent?.version ?? 0, wrote: false };
  writtenBuilds.push(second);
  return { version: (parent?.version ?? 0) + 1, wrote: true };
};
const mContactDrafts = getActiveDraftsForContact as unknown as ReturnType<typeof vi.fn>;
const mUpdateDraft = updateDraftContent as unknown as ReturnType<typeof vi.fn>;
const mListActiveDrafts = listActiveDrafts as unknown as ReturnType<typeof vi.fn>;
const mCardContext = getContactCardContext as unknown as ReturnType<typeof vi.fn>;
const mGoogleConfigured = googleConfigured as unknown as ReturnType<typeof vi.fn>;
const mSearch = searchMessages as unknown as ReturnType<typeof vi.fn>;
const mGetBody = getMessageBody as unknown as ReturnType<typeof vi.fn>;
const mParseDrive = parseDriveFileId as unknown as ReturnType<typeof vi.fn>;
const mReadDrive = readDriveLinkAsText as unknown as ReturnType<typeof vi.fn>;
const mBoard = getBoardSnapshot as unknown as ReturnType<typeof vi.fn>;
const mPriorTouches = getPriorTouches as unknown as ReturnType<typeof vi.fn>;

/** QA verdict that passes every submitted draft (echoes the packages from QA's input). */
const qaPassAll = (a: any) => {
  const { packages } = JSON.parse(a.input) as { packages: Array<{ drafts: unknown[] }> };
  return { passed: packages.flatMap((p) => p.drafts), flagged: [], revisionRequests: [], summary: 'all clear' };
};

/** A stored active draft as listActiveDrafts / getActiveDraftsForContact return it. */
const activeDraft = (over: Record<string, unknown> = {}) => ({
  id: 'd1', contactId: 'c1', apolloContactId: 'a1', contactName: 'Sam', company: 'Northwind Labs', ticketId: 'iss_lead',
  channel: 'email', variantId: 'v1', subject: 'Hi', body: 'draft body', reviewStatus: 'pending',
  hookId: 'new-leader', isFollowup: false, touchNumber: 1, proofClaims: ['proof-1'],
  prospectSources: [{ claim: 'opened a Denver office', url: 'https://northwind.example/news/denver' }],
  triggerSignal: 'opened a Denver office', contactSources: [{ label: 'press', url: 'https://northwind.example/news/denver' }],
  ...over,
});

const config = (): Config => loadConfig();

// A `request`-labeled ticket in a given column, carrying a second (non-request) label so we can prove the
// removal preserves the rest of the label set.
const reqIn = (stateName: string, over: Partial<LabeledIssue> = {}): LabeledIssue => ({
  id: `iss_${stateName.replace(/\s+/g, '_')}`,
  identifier: 'GTM-1',
  title: 'please look into X',
  body: 'extra context the operator wants acted on',
  stateName,
  priority: 2,
  labels: [
    { id: 'lbl_request', name: 'request' },
    { id: 'lbl_other', name: 'follow-up-due' },
  ],
  comments: [],
  ...over,
});

// A PM Review card — selected by COLUMN (not the `request` label; GTM_PM_REVIEW_QUEUE). `updatedAt`
// defaults to ancient so the implicit-triage grace is satisfied unless a test overrides it.
const pmCard = (over: Partial<LabeledIssue> = {}): LabeledIssue => ({
  id: 'pm_1',
  identifier: 'GTM-9',
  title: 'Northwind Labs — lead card',
  body: 'lead dossier body',
  stateName: 'PM Review',
  priority: 2,
  labels: [],
  comments: [],
  updatedAt: '2020-01-01T00:00:00Z',
  ...over,
});
const opComment = (body: string, createdAt: string) => ({ body, createdAt, userName: 'operator' });
const agentComment = (body: string, createdAt: string) => ({ body: `**PM — ${body}**`, createdAt, userName: null });

let nextPlan: { understanding: string; steps: Array<{ role: string; task: string }> };
let mList: ReturnType<typeof vi.spyOn>;
let mTransition: ReturnType<typeof vi.spyOn>;
let mPostWork: ReturnType<typeof vi.spyOn>;
let mSetLabels: ReturnType<typeof vi.spyOn>;
let mListPmReview: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(Coordinator.prototype, 'init').mockResolvedValue(undefined);
  vi.spyOn(Coordinator.prototype, 'isEnabled', 'get').mockReturnValue(true);
  mList = vi.spyOn(Coordinator.prototype, 'listRequests').mockResolvedValue([]);
  mTransition = vi.spyOn(Coordinator.prototype, 'transition').mockResolvedValue(undefined);
  mPostWork = vi.spyOn(Coordinator.prototype, 'postWork').mockResolvedValue(true);
  mSetLabels = vi.spyOn(Coordinator.prototype, 'setLabels').mockResolvedValue(true);
  mListPmReview = vi.spyOn(Coordinator.prototype, 'listPmReviewCards').mockResolvedValue([]);
  mCardContext.mockReset().mockResolvedValue(null);

  nextPlan = { understanding: 'research X then report', steps: [{ role: 'research', task: 'find X' }] };
  mRunAgent.mockReset().mockImplementation(async (a: any) =>
    a?.agent === 'pm' ? nextPlan : { result: `[${a?.agent}] did the work`, sources: [] },
  );
});

describe('processRequests — a request on a live lead card is fulfilled IN PLACE', () => {
  it('an In Sequence lead: posts the deliverable, strips `request`, but does NOT move the card to Done', async () => {
    mList.mockResolvedValue([reqIn('In Sequence')]);

    const res = await processRequests(config());

    // deliverable posted on the same card
    expect(mPostWork).toHaveBeenCalledWith('iss_In_Sequence', expect.stringContaining('request handled'), expect.any(String));
    // the card STAYS In Sequence — no transition at all (never an unconditional → Done)
    expect(mTransition).not.toHaveBeenCalled();
    // `request` stripped, the other label preserved (so the lane doesn't re-process it next run)
    expect(mSetLabels).toHaveBeenCalledWith('iss_In_Sequence', ['lbl_other']);
    // surfaced as kept-in-place
    expect(res.processed).toHaveLength(1);
    expect(res.processed[0]).toMatchObject({ keptInPlace: true, state: 'In Sequence' });
    expect(res.markdown).toContain('left in In Sequence');
  });

  // Driven from the REAL export (not a literal copy) so a column added to WORKFLOW_STATES later auto-gets
  // kept-in-place coverage; the membership test below guards the export's contents separately.
  it.each(REQUEST_LIFECYCLE_STATES)(
    'leaves a lead card in %s (never closes a lifecycle card to Done)',
    async (state) => {
      mList.mockResolvedValue([reqIn(state)]);
      const res = await processRequests(config());
      expect(mTransition).not.toHaveBeenCalled();
      expect(res.processed[0]).toMatchObject({ keptInPlace: true, state });
    },
  );
});

describe('processRequests — fetch_source (pull from email/Drive + distribute)', () => {
  beforeEach(() => {
    mGoogleConfigured.mockReset().mockReturnValue(true);
    mSearch.mockReset().mockResolvedValue([]);
    mGetBody.mockReset().mockResolvedValue({ id: 'm1', threadId: 't', from: 'jane@acme.example', subject: 'Contract', date: 'D', body: 'EMAIL BODY' });
    mParseDrive.mockReset().mockReturnValue(null);
    mReadDrive.mockReset().mockResolvedValue('DRIVE TEXT');
    mBoard.mockReset().mockResolvedValue([]);
  });

  const fetchPlan = (task: string) => {
    nextPlan = { understanding: 'pull it', steps: [{ role: 'fetch_source', task }] };
  };
  const analystInput = () => JSON.parse((mRunAgent.mock.calls.find((c: any) => c[0]?.agent === 'analyst')![0] as any).input);

  it('a Drive link → reads the doc (not the inbox) and posts the extracted summary on the ticket', async () => {
    fetchPlan('https://docs.google.com/document/d/ABC/edit');
    mParseDrive.mockReturnValue('ABC');
    mReadDrive.mockResolvedValue('Contract: 12 months, $40k');
    mList.mockResolvedValue([reqIn('Backlog')]);

    const res = await processRequests(config());

    expect(mReadDrive).toHaveBeenCalledWith('https://docs.google.com/document/d/ABC/edit');
    expect(mSearch).not.toHaveBeenCalled();
    expect(analystInput().source).toBe('Contract: 12 months, $40k');
    expect(mPostWork).toHaveBeenCalledWith('iss_Backlog', expect.stringContaining('fetch_source'), expect.any(String));
    expect(res.processed).toHaveLength(1);
  });

  it('gives the agent that reads private mail or Drive content no web or Apollo tools', async () => {
    fetchPlan('https://docs.google.com/document/d/ABC/edit');
    mParseDrive.mockReturnValue('ABC');
    mList.mockResolvedValue([reqIn('Backlog')]);

    await processRequests(config());

    const call = mRunAgent.mock.calls.find((c: any) => c[0]?.agent === 'analyst')![0] as any;
    expect(call.tools).toEqual([]);
    expect(call.allowedToolNames).toEqual([]);
  });

  it('an email ask → searches the inbox, reads the top hit body, feeds it to the Analyst', async () => {
    fetchPlan('from:jane@acme.example subject:contract');
    mSearch.mockResolvedValue([{ id: 'm1', threadId: 't', from: 'jane@acme.example', subject: 'Contract', date: 'D', snippet: '' }]);
    mList.mockResolvedValue([reqIn('Backlog')]);

    await processRequests(config());

    expect(mSearch).toHaveBeenCalledWith('from:jane@acme.example subject:contract', 5);
    expect(mGetBody).toHaveBeenCalledWith('m1');
    expect(analystInput().source).toContain('EMAIL BODY');
  });

  it('Google not configured → posts a graceful note (no throw), request still handled', async () => {
    fetchPlan('anything');
    mGoogleConfigured.mockReturnValue(false);
    mList.mockResolvedValue([reqIn('Backlog')]);

    const res = await processRequests(config());

    expect(mReadDrive).not.toHaveBeenCalled();
    expect(mSearch).not.toHaveBeenCalled();
    expect(mPostWork).toHaveBeenCalledWith('iss_Backlog', expect.any(String), expect.stringContaining('Google is not configured'));
    expect(res.processed).toHaveLength(1);
  });

  it('email not found → posts a "no matching email" note (never reads a body)', async () => {
    fetchPlan('from:nobody@nowhere.example');
    mSearch.mockResolvedValue([]);
    mList.mockResolvedValue([reqIn('Backlog')]);

    await processRequests(config());

    expect(mGetBody).not.toHaveBeenCalled();
    expect(mPostWork).toHaveBeenCalledWith('iss_Backlog', expect.any(String), expect.stringContaining('No matching email found'));
  });

  it('a read error → graceful note + a gap, but the request is still handled (not left for retry)', async () => {
    fetchPlan('https://drive.google.com/file/d/ABC/view');
    mParseDrive.mockReturnValue('ABC');
    mReadDrive.mockRejectedValue(new Error('403 insufficient scope'));
    mList.mockResolvedValue([reqIn('Backlog')]);

    const res = await processRequests(config());

    expect(mPostWork).toHaveBeenCalledWith('iss_Backlog', expect.any(String), expect.stringContaining('Could not read the source'));
    expect(res.processed).toHaveLength(1);
    expect(res.gaps.some((g) => /fetch_source: read failed/.test(g))).toBe(true);
  });

  it('distribution — attaches a copy to a MATCHING lead card, never the unrelated one', async () => {
    fetchPlan('https://docs.google.com/document/d/ABC/edit');
    mParseDrive.mockReturnValue('ABC');
    mReadDrive.mockResolvedValue('Northwind contract terms');
    const card = (company: string, linearIssueId: string) => ({ company, linearIssueId, contact: null, title: null, status: '', tier: null, channel: null, hookId: null, emailRevealed: false, trigger: null, drafts: { total: 0, approved: 0, held: 0, pending: 0 } });
    mBoard.mockResolvedValue([card('Northwind Labs', 'iss_northwind'), card('Other Co', 'iss_other')]);
    mRunAgent.mockImplementation(async (a: any) => (a?.agent === 'pm' ? nextPlan : { result: 'Summary of Northwind terms', sources: [], relatedCompanies: ['Northwind Labs'] }));
    mList.mockResolvedValue([reqIn('Backlog')]);

    await processRequests(config());

    expect(mPostWork).toHaveBeenCalledWith('iss_northwind', expect.stringContaining('pulled context'), expect.stringContaining('Summary of Northwind terms'));
    expect(mPostWork).not.toHaveBeenCalledWith('iss_other', expect.anything(), expect.anything());
  });

  it('routes a spaceless ≥20-char Gmail query to the INBOX, not Drive (no bare-token mis-parse)', async () => {
    fetchPlan('contractnegotiationthreadwithacme'); // ≥20 word-chars, no google.com URL
    mParseDrive.mockReturnValue('contractnegotiationthreadwithacme'); // even if it WOULD parse, the URL gate wins
    mSearch.mockResolvedValue([{ id: 'm1', threadId: 't', from: 'a@b.example', subject: 'S', date: 'D', snippet: '' }]);
    mList.mockResolvedValue([reqIn('Backlog')]);

    await processRequests(config());

    expect(mSearch).toHaveBeenCalledWith('contractnegotiationthreadwithacme', 5);
    expect(mReadDrive).not.toHaveBeenCalled();
  });

  const card = (company: string, id: string) => ({ company, linearIssueId: id, contact: null, title: null, status: '', tier: null, channel: null, hookId: null, emailRevealed: false, trigger: null, drafts: { total: 0, approved: 0, held: 0, pending: 0 } });
  const driveStep = (relatedCompanies: string[]) => {
    fetchPlan('https://docs.google.com/document/d/ABC/edit');
    mParseDrive.mockReturnValue('ABC');
    mReadDrive.mockResolvedValue('source text');
    mRunAgent.mockImplementation(async (a: any) => (a?.agent === 'pm' ? nextPlan : { result: 'summary', sources: [], relatedCompanies }));
    mList.mockResolvedValue([reqIn('Backlog')]);
  };
  const cardPosts = () => mPostWork.mock.calls.filter((c: any) => String(c[1]).includes('pulled context'));

  it('caps lead-card fan-out at MAX_LEAD_CARD_POSTS (3) even when more cards match', async () => {
    driveStep(['Labs']);
    mBoard.mockResolvedValue([card('A Labs', 'iss_a'), card('B Labs', 'iss_b'), card('C Labs', 'iss_c'), card('D Labs', 'iss_d'), card('E Labs', 'iss_e')]);
    await processRequests(config());
    expect(cardPosts()).toHaveLength(3); // capped, not 5
  });

  it('dedupes lead-card posts by issueId (two board rows for one card → one post)', async () => {
    driveStep(['Northwind Labs']);
    mBoard.mockResolvedValue([card('Northwind Labs', 'iss_dup'), card('Northwind Labs', 'iss_dup')]);
    await processRequests(config());
    expect(cardPosts().filter((c: any) => c[0] === 'iss_dup')).toHaveLength(1);
  });

  it('word-boundary match: "Kestrel" attaches to "Kestrel Pay" but NOT "Bluekestrel Holdings"', async () => {
    driveStep(['Kestrel']);
    mBoard.mockResolvedValue([card('Bluekestrel Holdings', 'iss_blue'), card('Kestrel Pay', 'iss_kestrel')]);
    await processRequests(config());
    expect(mPostWork).toHaveBeenCalledWith('iss_kestrel', expect.stringContaining('pulled context'), expect.any(String));
    expect(mPostWork).not.toHaveBeenCalledWith('iss_blue', expect.anything(), expect.anything());
  });

  it('caps the source text fed to the Analyst at MAX_SOURCE_CHARS (head)', async () => {
    fetchPlan('https://docs.google.com/document/d/ABC/edit');
    mParseDrive.mockReturnValue('ABC');
    mReadDrive.mockResolvedValue('Z'.repeat(50_000));
    mList.mockResolvedValue([reqIn('Backlog')]);
    await processRequests(config());
    const src = analystInput().source as string;
    expect(src.length).toBe(40_000);
    expect(src).toBe('Z'.repeat(40_000));
  });

  it('an empty/whitespace source short-circuits before the Analyst with a "source was empty" note', async () => {
    fetchPlan('https://docs.google.com/document/d/ABC/edit');
    mParseDrive.mockReturnValue('ABC');
    mReadDrive.mockResolvedValue('   ');
    mList.mockResolvedValue([reqIn('Backlog')]);
    await processRequests(config());
    expect(mRunAgent.mock.calls.some((c: any) => c[0]?.agent === 'analyst')).toBe(false);
    expect(mPostWork).toHaveBeenCalledWith('iss_Backlog', expect.any(String), expect.stringContaining('source was empty'));
  });
});

// The requests-lane `draft` step (runStep's drafter branch) reads the profile's audiences doc via
// safeRead and threads it into the Drafter's input alongside companyDoc.
describe('processRequests — draft step audiences-doc injection', () => {
  const drafterInput = () => JSON.parse((mRunAgent.mock.calls.find((c: any) => c[0]?.agent === 'drafter')![0] as any).input);

  it('threads the real audiences doc + companyDoc into the draft step\'s input', async () => {
    nextPlan = { understanding: 'draft a note', steps: [{ role: 'draft', task: 'write a note to Northwind Labs' }] };
    mList.mockResolvedValue([reqIn('Backlog')]);
    await processRequests(config());
    const input = drafterInput();
    expect(typeof input.audiencesDoc).toBe('string');
    expect(input.audiencesDoc.length).toBeGreaterThan(0);
    expect(input.audiencesDoc).toContain('How agents use this file');
    expect(typeof input.companyDoc).toBe('string');
    expect(input.companyDoc.length).toBeGreaterThan(0);
    expect(input.task).toContain('audiencesDoc');
  });
});

// sdr.md tells the SDR its knowledge includes the injected `audiencesDoc`, so the requests-lane `research`
// step (runStep's SDR branch) carries it too. Same guarded-read pattern as the draft step above.
describe('processRequests — research step audiences-doc injection', () => {
  it('threads the real audiences doc into the research step\'s input', async () => {
    nextPlan = { understanding: 'research X', steps: [{ role: 'research', task: 'find X' }] };
    mList.mockResolvedValue([reqIn('Backlog')]);
    await processRequests(config());
    const input = JSON.parse((mRunAgent.mock.calls.find((c: any) => c[0]?.agent === 'sdr')![0] as any).input);
    expect(typeof input.audiencesDoc).toBe('string');
    expect(input.audiencesDoc.length).toBeGreaterThan(0);
    expect(input.audiencesDoc).toContain('How agents use this file');
  });
});

describe('processRequests — a STANDALONE request ticket still closes to Done', () => {
  it.each(['Backlog', 'Triage', 'Todo', ''])('closes a request ticket in "%s" (outside the lead lifecycle) to Done', async (state) => {
    mList.mockResolvedValue([reqIn(state)]);
    const res = await processRequests(config());
    expect(mTransition).toHaveBeenCalledWith(reqIn(state).id, 'Done');
    expect(mSetLabels).toHaveBeenCalledWith(reqIn(state).id, ['lbl_other']); // label still stripped
    expect(res.processed[0]).toMatchObject({ keptInPlace: false, state });
    expect(res.markdown).toContain('→ Done');
  });
});

describe('processRequests — the close-out is robust', () => {
  it('an unclear request (empty plan) on an In Sequence card posts clarification and does NOT move it to Done', async () => {
    nextPlan = { understanding: 'too vague — what timeframe?', steps: [] };
    mList.mockResolvedValue([reqIn('In Sequence')]);

    const res = await processRequests(config());

    expect(mPostWork).toHaveBeenCalledWith('iss_In_Sequence', expect.stringContaining('needs clarification'), expect.any(String));
    expect(mTransition).not.toHaveBeenCalled(); // never yanks the lead, even when it can't action the ask
    expect(mSetLabels).toHaveBeenCalledWith('iss_In_Sequence', ['lbl_other']); // label cleared so it isn't re-picked
    expect(res.unclear).toHaveLength(1);
    expect(res.processed).toHaveLength(0);
  });

  it('a deliverable that fails to post leaves the request UNTOUCHED (no transition, label kept) for a clean retry', async () => {
    mPostWork.mockResolvedValue(false); // the post failed
    mList.mockResolvedValue([reqIn('Backlog')]); // standalone — would otherwise close to Done

    const res = await processRequests(config());

    expect(mTransition).not.toHaveBeenCalled();
    expect(mSetLabels).not.toHaveBeenCalled(); // removeRequestTag is never reached — `request` stays for retry
    expect(res.processed).toHaveLength(0);
    expect(res.gaps.some((g) => /deliverable failed to post/i.test(g))).toBe(true);
  });

  it('strips `request` even when it is the ONLY label (clears the idempotency barrier with an empty set)', async () => {
    mList.mockResolvedValue([reqIn('In Sequence', { labels: [{ id: 'lbl_request', name: 'request' }] })]);
    const res = await processRequests(config());
    expect(mSetLabels).toHaveBeenCalledWith('iss_In_Sequence', []); // request removed, nothing else to keep
    expect(mTransition).not.toHaveBeenCalled();
    expect(res.processed[0]).toMatchObject({ keptInPlace: true });
  });

  it('when no `request` label id is resolvable: skips the label strip + records a gap, but still posts + closes', async () => {
    mList.mockResolvedValue([reqIn('Backlog', { labels: [{ id: 'lbl_other', name: 'follow-up-due' }] })]);
    const res = await processRequests(config());
    expect(mPostWork).toHaveBeenCalledWith('iss_Backlog', expect.stringContaining('request handled'), expect.any(String));
    expect(mTransition).toHaveBeenCalledWith('iss_Backlog', 'Done'); // close-out is independent of the label strip
    expect(mSetLabels).not.toHaveBeenCalled(); // removeRequestTag bails when the `request` label id is missing
    expect(res.gaps.some((g) => /could not find the .request. label/i.test(g))).toBe(true);
  });

  it('a MIXED batch is handled independently: a live lead stays put while a standalone ticket closes to Done', async () => {
    mList.mockResolvedValue([
      reqIn('In Sequence', { id: 'iss_a', identifier: 'GTM-A' }),
      reqIn('Backlog', { id: 'iss_b', identifier: 'GTM-B' }),
    ]);
    const res = await processRequests(config());
    // only the standalone (Backlog) ticket is transitioned, and to Done; the In Sequence lead never moves
    expect(mTransition).toHaveBeenCalledTimes(1);
    expect(mTransition).toHaveBeenCalledWith('iss_b', 'Done');
    expect(mTransition).not.toHaveBeenCalledWith('iss_a', expect.anything());
    // both deliverables posted + both `request` labels stripped (other labels preserved)
    expect(mPostWork).toHaveBeenCalledWith('iss_a', expect.stringContaining('request handled'), expect.any(String));
    expect(mPostWork).toHaveBeenCalledWith('iss_b', expect.stringContaining('request handled'), expect.any(String));
    expect(mSetLabels).toHaveBeenCalledWith('iss_a', ['lbl_other']);
    expect(mSetLabels).toHaveBeenCalledWith('iss_b', ['lbl_other']);
    // per-request outcome is correct (no state-leak across loop iterations)
    const byId = Object.fromEntries(res.processed.map((p) => [p.identifier, p]));
    expect(byId['GTM-A']).toMatchObject({ keptInPlace: true, state: 'In Sequence' });
    expect(byId['GTM-B']).toMatchObject({ keptInPlace: false, state: 'Backlog' });
  });
});

describe('REQUEST_LIFECYCLE_STATES — the preserve set', () => {
  it('includes every lead-lifecycle column and excludes the terminals', () => {
    for (const s of ['Sourced', 'Qualified', 'Drafting', 'QA', 'PM Review', 'Ready for Review', 'Approved', 'Staged', 'In Sequence', 'Timeout', 'Replied', 'Held']) {
      expect(REQUEST_LIFECYCLE_STATES).toContain(s);
    }
    for (const s of ['Done', 'Trash', 'Canceled']) {
      expect(REQUEST_LIFECYCLE_STATES).not.toContain(s);
    }
  });
});

// Mistake coaching: a reject-reason label on a non-terminal `request` ticket runs the deterministic coaching
// path (diagnose → log the lesson → re-work the lead) INSTEAD of the generic planner.
describe('processRequests — mistake coaching (reject label + comment + request)', () => {
  const DIAG = { offendingAgent: 'Drafter', rootCause: 'cited a partnership that does not exist', rule: 'never assert a partnership without a sourced URL', disposition: 'cancel' as const };
  // mRunAgent: the coaching path calls the PM (diagnosis) and, on a revise, the Drafter (edits). Default both.
  const wireCoachAgents = (diag: Record<string, unknown> = DIAG, revise: Record<string, unknown> = { revisions: [{ ref: '1', newBody: 'fixed copy' }], summary: 'applied the rule' }) =>
    mRunAgent.mockReset().mockImplementation(async (a: any) => (a?.agent === 'pm' ? diag : a?.agent === 'drafter' ? revise : a?.agent === 'qa' ? qaPassAll(a) : { result: `[${a?.agent}] did the work`, sources: [] }));
  const coachTicket = (over: Partial<LabeledIssue> = {}) =>
    reqIn('Ready for Review', {
      labels: [{ id: 'lbl_request', name: 'request' }, { id: 'lbl_hall', name: 'hallucination' }],
      comments: [{ body: 'this company never partnered with us — the Drafter made it up', createdAt: '2026-06-29T00:00:00Z', userName: 'operator' }],
      ...over,
    });
  let mHold: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    mHold = vi.spyOn(Coordinator.prototype, 'holdTicket').mockResolvedValue(undefined);
    mGetContact.mockReset().mockResolvedValue({ id: 'c1', status: 'drafting' });
    mGetLearnings.mockReset().mockResolvedValue(null);
    writtenBuilds = [];
    mAppendRetry.mockReset().mockImplementation(fakeAppendRetry);
    mContactDrafts.mockReset().mockResolvedValue([{ id: 'd1', contactId: 'c1', apolloContactId: 'a1', contactName: 'Sam', company: 'Acme', ticketId: 'iss_Ready_for_Review', channel: 'email', variantId: 'v1', subject: 'Hi', body: 'made-up partnership claim' }]);
    mUpdateDraft.mockReset().mockResolvedValue(undefined);
  });

  it('runs the coaching path (not the planner): diagnoses, merges a binding lesson into learnings, posts it', async () => {
    wireCoachAgents();
    mList.mockResolvedValue([coachTicket()]);
    const res = await processRequests(config());
    // diagnosis ran on the PM with the offending draft + operator note as DATA
    const pmCall = JSON.parse(mRunAgent.mock.calls.find((c: any) => c[0]?.agent === 'pm')![0].input);
    expect(pmCall.rejectCategory).toBe('hallucination');
    expect(pmCall.operatorNote).toContain('made it up');
    expect(pmCall.offendingDrafts).toHaveLength(1);
    // lesson merged into the active learnings as a new version, with the rule recorded (version is
    // server-assigned by the 0020 RPC now — the content is what the caller owns)
    expect(writtenBuilds).toHaveLength(1);
    expect((writtenBuilds[0]!.content as any).operatorCoaching[0]).toMatchObject({ ticket: 'GTM-1', category: 'hallucination', rule: DIAG.rule });
    expect(writtenBuilds[0]!.writtenBy).toBe('Operator');
    // posted the lesson on the ticket
    expect(mPostWork).toHaveBeenCalledWith('iss_Ready_for_Review', expect.stringContaining('logged this lesson'), expect.stringContaining(DIAG.rule));
    expect(res.processed[0]).toMatchObject({ plan: 'coaching:hallucination→cancel' });
  });

  it('disposition=cancel routes the lead to its terminal column via holdTicket (no Done transition, no double-strip)', async () => {
    wireCoachAgents({ ...DIAG, disposition: 'cancel' });
    mList.mockResolvedValue([coachTicket()]);
    await processRequests(config());
    expect(mHold).toHaveBeenCalledWith('iss_Ready_for_Review', 'hallucination', expect.stringContaining('cancelled'), expect.any(String));
    expect(mTransition).not.toHaveBeenCalledWith('iss_Ready_for_Review', 'Done');
    // holdTicket strips labels itself — the coaching path must NOT also setLabels to remove `request`
    expect(mSetLabels).not.toHaveBeenCalled();
  });

  it('disposition=revise re-works the contact draft (applies the rule) and keeps the lead card in place', async () => {
    wireCoachAgents({ ...DIAG, disposition: 'revise' }, { revisions: [{ ref: '1', newBody: 'sourced, accurate copy' }], summary: 'fixed' });
    mList.mockResolvedValue([coachTicket({ labels: [{ id: 'lbl_request', name: 'request' }, { id: 'lbl_qa', name: 'qa-fail' }] })]);
    await processRequests(config());
    expect(mUpdateDraft).toHaveBeenCalledWith('d1', expect.objectContaining({ body: 'sourced, accurate copy' }));
    expect(mHold).not.toHaveBeenCalled();
    // kept in place: no Done transition; `request` stripped, the rest of the label set preserved
    expect(mTransition).not.toHaveBeenCalledWith('iss_Ready_for_Review', 'Done');
    expect(mSetLabels).toHaveBeenCalledWith('iss_Ready_for_Review', ['lbl_qa']);
  });

  it('idempotent: a lesson already in the seen-ledger is NOT re-appended (posts the already-logged note)', async () => {
    wireCoachAgents();
    mGetLearnings.mockResolvedValue({ version: 3, content: { operatorCoachingSeen: ['GTM-1|hallucination'] } });
    mList.mockResolvedValue([coachTicket()]);
    await processRequests(config());
    expect(writtenBuilds).toHaveLength(0); // dedup hit inside the retry build — nothing written
    expect(mPostWork).toHaveBeenCalledWith('iss_Ready_for_Review', expect.stringContaining('logged this lesson'), expect.stringContaining('already logged'));
  });

  it('a reject label on a TERMINAL card is NOT coached (the pipeline already killed it) — falls to the planner', async () => {
    nextPlan = { understanding: 'do the ask', steps: [{ role: 'analysis', task: 'x' }] };
    mRunAgent.mockReset().mockImplementation(async (a: any) => (a?.agent === 'pm' ? nextPlan : { result: 'ok', sources: [] }));
    mList.mockResolvedValue([reqIn('Canceled', { labels: [{ id: 'lbl_request', name: 'request' }, { id: 'lbl_qa', name: 'qa-fail' }] })]);
    await processRequests(config());
    expect(mAppendRetry).not.toHaveBeenCalled();
    expect(mGetContact).not.toHaveBeenCalled();
    expect(mPostWork).toHaveBeenCalledWith('iss_Canceled', expect.stringContaining('request handled'), expect.any(String));
  });

  it('a diagnosis failure leaves `request` for retry (no close-out, no clobbered learning)', async () => {
    mRunAgent.mockReset().mockRejectedValue(new Error('model down'));
    mList.mockResolvedValue([coachTicket()]);
    const res = await processRequests(config());
    expect(mAppendRetry).not.toHaveBeenCalled();
    expect(mSetLabels).not.toHaveBeenCalled(); // request NOT stripped → retries
    expect(mTransition).not.toHaveBeenCalled();
    expect(res.gaps.some((g) => /coaching failed/.test(g))).toBe(true);
  });

  it('standalone coaching ticket with no lead downgrades revise→none and closes to Done', async () => {
    wireCoachAgents({ ...DIAG, disposition: 'revise' });
    mGetContact.mockResolvedValue(null); // no lead behind this ticket
    mList.mockResolvedValue([coachTicket({ stateName: 'Backlog', id: 'iss_Backlog' })]);
    await processRequests(config());
    expect(mUpdateDraft).not.toHaveBeenCalled();
    expect(mHold).not.toHaveBeenCalled();
    expect(writtenBuilds).toHaveLength(1); // the lesson is still captured
    expect(mTransition).toHaveBeenCalledWith('iss_Backlog', 'Done');
  });

  it('disposition=cancel with NO draft (e.g. no-draft category) downgrades to none — no holdTicket, kept in place', async () => {
    wireCoachAgents({ ...DIAG, disposition: 'cancel' });
    mContactDrafts.mockResolvedValue([]); // contact exists but has no active draft to cancel
    mList.mockResolvedValue([coachTicket({ labels: [{ id: 'lbl_request', name: 'request' }, { id: 'lbl_nd', name: 'no-draft' }] })]);
    const res = await processRequests(config());
    expect(mHold).not.toHaveBeenCalled();
    expect(writtenBuilds).toHaveLength(1);
    expect(mTransition).not.toHaveBeenCalledWith('iss_Ready_for_Review', 'Done'); // lifecycle card kept in place
    expect(mSetLabels).toHaveBeenCalledWith('iss_Ready_for_Review', ['lbl_nd']); // `request` stripped
    expect(res.processed[0]).toMatchObject({ plan: 'coaching:no-draft→none' });
  });

  it('disposition=revise with the contact holding NO active draft downgrades to none (the offending draft is gone)', async () => {
    wireCoachAgents({ ...DIAG, disposition: 'revise' });
    mContactDrafts.mockResolvedValue([]); // contact exists, but no active draft (e.g. already terminal)
    mList.mockResolvedValue([coachTicket({ labels: [{ id: 'lbl_request', name: 'request' }, { id: 'lbl_qa', name: 'qa-fail' }] })]);
    const res = await processRequests(config());
    expect(mUpdateDraft).not.toHaveBeenCalled();
    expect(mHold).not.toHaveBeenCalled();
    expect(res.processed[0]).toMatchObject({ plan: 'coaching:qa-fail→none' });
  });

  it('re-seen (already-logged) run does NOT re-enact the disposition — no re-append, no re-hold, no re-revise', async () => {
    wireCoachAgents({ ...DIAG, disposition: 'cancel' });
    mGetLearnings.mockResolvedValue({ version: 3, content: { operatorCoachingSeen: ['GTM-1|hallucination'] } });
    mList.mockResolvedValue([coachTicket()]);
    await processRequests(config());
    expect(writtenBuilds).toHaveLength(0); // dedup against the seen-ledger — nothing written
    expect(mHold).not.toHaveBeenCalled(); // disposition NOT re-enacted on a re-seen run
    expect(mUpdateDraft).not.toHaveBeenCalled();
    expect(mSetLabels).toHaveBeenCalledWith('iss_Ready_for_Review', ['lbl_hall']); // still closes out (strips request)
  });

  it('idempotency dedups against the SEEN ledger, not the (truncated) injected entries', async () => {
    wireCoachAgents();
    // operatorCoaching entries do NOT contain this ticket (it aged out of the injected window), but the seen
    // ledger does — so it must still be treated as already-logged (deduping against the truncated list would miss it).
    mGetLearnings.mockResolvedValue({ version: 3, content: { operatorCoaching: [{ ticket: 'GTM-OTHER', category: 'qa-fail', rule: 'x' }], operatorCoachingSeen: ['GTM-1|hallucination'] } });
    mList.mockResolvedValue([coachTicket()]);
    await processRequests(config());
    expect(writtenBuilds).toHaveLength(0);
  });

  it('first reject label wins when several are present (precedence drives the terminal routing)', async () => {
    wireCoachAgents({ ...DIAG, disposition: 'cancel' });
    // hallucination precedes qa-fail in REJECT_CATEGORIES → it must be the category passed to holdTicket.
    mList.mockResolvedValue([coachTicket({ labels: [{ id: 'lbl_request', name: 'request' }, { id: 'lbl_qa', name: 'qa-fail' }, { id: 'lbl_hall', name: 'hallucination' }] })]);
    await processRequests(config());
    expect(mHold).toHaveBeenCalledWith('iss_Ready_for_Review', 'hallucination', expect.any(String), expect.any(String));
  });

  it('reject-label match is case-insensitive', async () => {
    wireCoachAgents({ ...DIAG, disposition: 'none' });
    mList.mockResolvedValue([coachTicket({ labels: [{ id: 'lbl_request', name: 'request' }, { id: 'lbl_hall', name: 'Hallucination' }] })]);
    const res = await processRequests(config());
    expect(writtenBuilds).toHaveLength(1);
    expect(res.processed[0]).toMatchObject({ plan: 'coaching:hallucination→none' });
  });
});

// operatorNote: only the operator's words reach the diagnosis — agent posts (bold role heading) filtered, freshest
// comments first (oldest-first for reading), body capped. A broken filter would feed the PM its own prior output.
describe('operatorNote — operator-words-only extraction', () => {
  const issue = (body: string, comments: Array<{ body: string; createdAt: string }>): LabeledIssue => ({
    id: 'i', identifier: 'GTM-1', title: 't', body, stateName: 'Ready for Review', priority: 2, labels: [],
    comments: comments.map((c) => ({ ...c, userName: 'x' })),
  });
  it('drops agent posts (AGENT_HEADING) and keeps only operator comments', () => {
    const note = operatorNote(issue('body', [
      { body: 'the trigger was stale', createdAt: '2026-06-29T01:00:00Z' },
      { body: '**PM — logged this lesson 📒**\n\nRule: ...', createdAt: '2026-06-29T02:00:00Z' },
      { body: '**QA — flag**\n\nfactual', createdAt: '2026-06-29T03:00:00Z' },
    ]));
    expect(note).toContain('the trigger was stale');
    expect(note).not.toContain('logged this lesson');
    expect(note).not.toContain('QA — flag');
  });
  it('caps a very long body at 4000 chars', () => {
    expect(operatorNote(issue('x'.repeat(9000), [])).length).toBeLessThanOrEqual(4000);
  });
  it('keeps the freshest five operator comments (drops the oldest beyond that)', () => {
    const cs = Array.from({ length: 6 }, (_, i) => ({ body: `note-${i}`, createdAt: `2026-06-29T0${i}:00:00Z` }));
    const note = operatorNote(issue('', cs));
    expect(note).not.toContain('note-0'); // oldest dropped (freshest-5 kept)
    expect(note).toContain('note-5');
  });
});

// Strategy-rec adoption: the operator's `adopt`/`unadopt` gesture on the Morning Brief ticket.
describe('isBriefTicket', () => {
  const base: LabeledIssue = { id: 'i', identifier: 'GTM-1', title: 'x', body: '', stateName: 'Backlog', priority: 0, labels: [], comments: [] };

  it('true when the state is Daily Brief', () => {
    expect(isBriefTicket({ ...base, stateName: 'Daily Brief', title: 'anything' })).toBe(true);
  });

  it('true when the title carries the dated Morning Brief prefix', () => {
    expect(isBriefTicket({ ...base, stateName: 'Backlog', title: 'Morning Brief — 2026-07-08' })).toBe(true);
  });

  it('false for an ordinary prospect/request ticket', () => {
    expect(isBriefTicket({ ...base, stateName: 'In Sequence', title: 'please look into X' })).toBe(false);
  });
});

describe('newAdoptGestures — parsing (unit)', () => {
  const issueWith = (comments: Array<{ body: string; createdAt: string }>): LabeledIssue => ({
    id: 'i',
    identifier: 'GTM-BRIEF',
    title: 'Morning Brief — 2026-07-08',
    body: '',
    stateName: 'Daily Brief',
    priority: 0,
    labels: [],
    comments: comments.map((c) => ({ ...c, userName: 'operator' })),
  });

  it('recognizes a leading "adopt R-xxxxxx" comment', () => {
    const out = newAdoptGestures(issueWith([{ body: 'adopt R-abc123', createdAt: 'T1' }]), new Set());
    expect(out).toEqual([{ kind: 'adopt', id: 'R-abc123', commentKey: 'GTM-BRIEF|T1', createdAt: 'T1' }]);
  });

  it('recognizes a leading "unadopt R-xxxxxx" comment, case-insensitively', () => {
    const out = newAdoptGestures(issueWith([{ body: 'UNADOPT R-abc123', createdAt: 'T1' }]), new Set());
    expect(out).toEqual([{ kind: 'unadopt', id: 'R-abc123', commentKey: 'GTM-BRIEF|T1', createdAt: 'T1' }]);
  });

  it('recognizes the CONS- and X- families too (the shared grammar)', () => {
    expect(newAdoptGestures(issueWith([{ body: 'adopt CONS-1a2b3c', createdAt: 'T1' }]), new Set())[0]).toMatchObject({ id: 'CONS-1a2b3c' });
    expect(newAdoptGestures(issueWith([{ body: 'adopt X-1a2b3c', createdAt: 'T1' }]), new Set())[0]).toMatchObject({ id: 'X-1a2b3c' });
  });

  it('ignores "adopt"/"unadopt" mentioned mid-sentence — the keyword must LEAD the comment', () => {
    const out = newAdoptGestures(issueWith([{ body: 'I think we should adopt R-abc123 next quarter', createdAt: 'T1' }]), new Set());
    expect(out).toEqual([]);
  });

  it('tolerates leading whitespace before the keyword', () => {
    const out = newAdoptGestures(issueWith([{ body: '   adopt R-abc123', createdAt: 'T1' }]), new Set());
    expect(out).toHaveLength(1);
  });

  it('does not collide with existing gesture keywords (approve/hold/positive/meeting/linkedin-sent/disp-*)', () => {
    const near = ['approve R-abc123', 'hold R-abc123', 'positive R-abc123', 'meeting R-abc123', 'linkedin-sent R-abc123', 'disp-close R-abc123'];
    for (const body of near) {
      expect(newAdoptGestures(issueWith([{ body, createdAt: 'T1' }]), new Set()), body).toEqual([]);
    }
  });

  it('a malformed id (wrong hex length, bad prefix) is not recognized', () => {
    expect(newAdoptGestures(issueWith([{ body: 'adopt R-abc12', createdAt: 'T1' }]), new Set())).toEqual([]);
    expect(newAdoptGestures(issueWith([{ body: 'adopt Q-abc123', createdAt: 'T1' }]), new Set())).toEqual([]);
  });

  it('skips an agent-heading comment even when it mentions an adopted id', () => {
    const out = newAdoptGestures(
      issueWith([{ body: '**PM — adopted strategy ✅**\n\n`R-abc123` is now adopted — every agent treats it like a coaching rule.', createdAt: 'T1' }]),
      new Set(),
    );
    expect(out).toEqual([]);
  });

  it('skips a comment whose key is already in the seen set (the idempotency latch)', () => {
    const out = newAdoptGestures(issueWith([{ body: 'adopt R-abc123', createdAt: 'T1' }]), new Set(['GTM-BRIEF|T1']));
    expect(out).toEqual([]);
  });

  it('finds multiple gestures across multiple comments, returned OLDEST first', () => {
    const out = newAdoptGestures(
      issueWith([
        { body: 'unadopt R-222222', createdAt: '2026-07-08T12:00:00Z' },
        { body: 'adopt R-111111', createdAt: '2026-07-08T09:00:00Z' },
      ]),
      new Set(),
    );
    expect(out.map((g) => g.id)).toEqual(['R-111111', 'R-222222']);
  });

  // The regex is /i-flagged (hand-typed input) but the ledgers hold canonical ids, so a case-mangled
  // capture must be canonicalized at parse time or every downstream lookup silently misses.
  it('canonicalizes a case-mangled id at parse time (uppercase prefix, lowercase hex)', () => {
    expect(newAdoptGestures(issueWith([{ body: 'adopt R-ABC123', createdAt: 'T1' }]), new Set())[0]).toMatchObject({ kind: 'adopt', id: 'R-abc123' });
    expect(newAdoptGestures(issueWith([{ body: 'unadopt r-abc123', createdAt: 'T1' }]), new Set())[0]).toMatchObject({ kind: 'unadopt', id: 'R-abc123' });
    expect(newAdoptGestures(issueWith([{ body: 'adopt cons-ABCDEF', createdAt: 'T1' }]), new Set())[0]).toMatchObject({ id: 'CONS-abcdef' });
  });

  // Decorated gestures: leading emphasis stripped like the sibling parsers (approvals.ts
  // commandFromComments), and the id may arrive wrapped exactly as the brief itself renders it.
  it('parses a fully-bolded gesture (**adopt R-abc123**)', () => {
    expect(newAdoptGestures(issueWith([{ body: '**adopt R-abc123**', createdAt: 'T1' }]), new Set())[0]).toMatchObject({ id: 'R-abc123' });
  });

  it('parses a code-spanned gesture (`adopt R-abc123`) — the affordance line renders it this way', () => {
    expect(newAdoptGestures(issueWith([{ body: '`adopt R-abc123`', createdAt: 'T1' }]), new Set())[0]).toMatchObject({ id: 'R-abc123' });
  });

  it('parses a bracket-wrapped id (adopt [R-abc123]) — the rec line renders `[R-…]` with brackets', () => {
    expect(newAdoptGestures(issueWith([{ body: 'adopt [R-abc123]', createdAt: 'T1' }]), new Set())[0]).toMatchObject({ id: 'R-abc123' });
  });

  it('parses a code-spanned id (adopt `R-abc123`)', () => {
    expect(newAdoptGestures(issueWith([{ body: 'adopt `R-abc123`', createdAt: 'T1' }]), new Set())[0]).toMatchObject({ id: 'R-abc123' });
  });

  it('a decorated MID-SENTENCE mention still does not trigger (emphasis-strip must not defeat the anchor)', () => {
    expect(newAdoptGestures(issueWith([{ body: '**I think we should adopt R-abc123 next quarter**', createdAt: 'T1' }]), new Set())).toEqual([]);
    expect(newAdoptGestures(issueWith([{ body: '`we could adopt R-abc123`', createdAt: 'T1' }]), new Set())).toEqual([]);
  });
});

describe('processRequests — strategy-rec adoption (the `adopt`/`unadopt` gesture on the Morning Brief ticket)', () => {
  const briefTicket = (over: Partial<LabeledIssue> = {}): LabeledIssue => ({
    id: 'iss_brief',
    identifier: 'GTM-BRIEF',
    title: 'Morning Brief — 2026-07-08',
    body: '# Morning Brief — 2026-07-08',
    stateName: 'Daily Brief',
    priority: 0,
    labels: [{ id: 'lbl_request', name: 'request' }],
    comments: [],
    ...over,
  });
  const comment = (body: string, createdAt: string) => ({ body, createdAt, userName: 'operator' });
  const REC_ID = 'R-abc123';
  const learningsWithPending = (extra: Record<string, unknown> = {}) => ({
    version: 3,
    content: {
      pendingStrategyRecs: [{ id: REC_ID, recommendation: 'Scale dirty-crm hooks', supportingData: 'converts well' }],
      ...extra,
    },
  });

  beforeEach(() => {
    mGetLearnings.mockReset().mockResolvedValue(null);
    writtenBuilds = [];
    mAppendRetry.mockReset().mockImplementation(fakeAppendRetry);
  });

  it('adopts the rec: writes exactly one adoptedStrategy entry, posts one confirmation, strips the label, leaves the ticket state untouched', async () => {
    mGetLearnings.mockResolvedValue(learningsWithPending());
    mList.mockResolvedValue([briefTicket({ comments: [comment('adopt R-abc123', '2026-07-08T10:00:00Z')] })]);

    const res = await processRequests(config());

    expect(writtenBuilds).toHaveLength(1);
    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect(content.adoptedStrategy).toEqual([{ id: REC_ID, recommendation: 'Scale dirty-crm hooks', supportingData: 'converts well', adoptedAt: expect.any(String), ticket: 'GTM-BRIEF' }]);
    expect(content.adoptGestureSeen).toEqual(['GTM-BRIEF|2026-07-08T10:00:00Z']);
    expect(writtenBuilds[0]!.writtenBy).toBe('Operator');

    expect(mPostWork).toHaveBeenCalledTimes(1);
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', 'PM — adopted strategy ✅', expect.stringContaining(REC_ID));
    expect(mSetLabels).toHaveBeenCalledWith('iss_brief', []); // `request` stripped; nothing else to keep
    expect(mTransition).not.toHaveBeenCalled(); // STATE TRAP — a brief ticket never transitions
    expect(res.processed[0]).toMatchObject({ keptInPlace: true, state: 'Daily Brief' });
  });

  it('a duplicate adopt (id already in adoptedStrategy) is a membership no-op: no duplicate entry, a no-change confirmation, still latches the comment', async () => {
    mGetLearnings.mockResolvedValue(
      learningsWithPending({ adoptedStrategy: [{ id: REC_ID, recommendation: 'Scale dirty-crm hooks', supportingData: 'converts well', adoptedAt: '2026-07-01T00:00:00Z', ticket: 'GTM-OLD' }] }),
    );
    mList.mockResolvedValue([briefTicket({ comments: [comment('adopt R-abc123', '2026-07-08T10:00:00Z')] })]);

    await processRequests(config());

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect(content.adoptedStrategy).toHaveLength(1); // no duplicate appended
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', 'PM — adopted strategy ✅', expect.stringContaining('already adopted'));
    // the comment is still latched (so it doesn't get re-evaluated forever)
    expect(content.adoptGestureSeen).toContain('GTM-BRIEF|2026-07-08T10:00:00Z');
  });

  it('an id absent from pendingStrategyRecs (aged out) posts a note instead of failing', async () => {
    mGetLearnings.mockResolvedValue(learningsWithPending()); // only R-abc123 is pending
    mList.mockResolvedValue([briefTicket({ comments: [comment('adopt R-999999', '2026-07-08T10:00:00Z')] })]);

    const res = await processRequests(config());

    expect(mPostWork).toHaveBeenCalledWith('iss_brief', expect.stringContaining("couldn't adopt"), expect.stringContaining('R-999999'));
    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect(content.adoptedStrategy).toEqual([]); // nothing adopted
    expect(content.adoptGestureSeen).toContain('GTM-BRIEF|2026-07-08T10:00:00Z'); // still latched
    expect(res.processed[0]).toMatchObject({ keptInPlace: true });
  });

  it('KEY fallback: an id-BEARING rec under the LEGACY `strategyRecs` key is adoptable when `pendingStrategyRecs` is absent', async () => {
    // Scope: this exercises the legacy-KEY lookup path with an entry that carries an id. A rec written
    // before ids existed has none — that case is next.
    mGetLearnings.mockResolvedValue({ version: 1, content: { strategyRecs: [{ id: REC_ID, recommendation: 'legacy rec', supportingData: 'x' }] } });
    mList.mockResolvedValue([briefTicket({ comments: [comment('adopt R-abc123', '2026-07-08T10:00:00Z')] })]);

    await processRequests(config());

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect((content.adoptedStrategy as Array<{ recommendation: string }>)[0]?.recommendation).toBe('legacy rec');
  });

  it('a legacy rec with no id field (older learnings data) cannot be adopted by id → reports aged-out', async () => {
    mGetLearnings.mockResolvedValue({ version: 1, content: { strategyRecs: [{ recommendation: 'legacy rec', supportingData: 'x' }] } });
    mList.mockResolvedValue([briefTicket({ comments: [comment('adopt R-abc123', '2026-07-08T10:00:00Z')] })]);

    await processRequests(config());

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect(content.adoptedStrategy).toEqual([]); // nothing adoptable — the old entry has no id to match
    expect(content.adoptGestureSeen).toContain('GTM-BRIEF|2026-07-08T10:00:00Z'); // still latched
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', expect.stringContaining("couldn't adopt"), expect.stringContaining('R-abc123'));
  });

  it('processes MULTIPLE new gestures found in one scan atomically (one learnings write, one confirmation each)', async () => {
    mGetLearnings.mockResolvedValue({
      version: 3,
      content: {
        pendingStrategyRecs: [
          { id: 'R-111111', recommendation: 'first rec', supportingData: 'a' },
          { id: 'R-222222', recommendation: 'second rec', supportingData: 'b' },
        ],
      },
    });
    mList.mockResolvedValue([
      briefTicket({ comments: [comment('adopt R-111111', '2026-07-08T09:00:00Z'), comment('adopt R-222222', '2026-07-08T10:00:00Z')] }),
    ]);

    await processRequests(config());

    expect(writtenBuilds).toHaveLength(1); // one atomic append for the whole batch
    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    const ids = (content.adoptedStrategy as Array<{ id: string }>).map((a) => a.id).sort();
    expect(ids).toEqual(['R-111111', 'R-222222']);
    expect(mPostWork).toHaveBeenCalledTimes(2); // one confirmation per gesture
  });

  it('a stale (already-seen) comment is skipped — falls through to the planner instead of re-adopting', async () => {
    mGetLearnings.mockResolvedValue(learningsWithPending({ adoptGestureSeen: ['GTM-BRIEF|2026-07-08T10:00:00Z'] }));
    mList.mockResolvedValue([briefTicket({ comments: [comment('adopt R-abc123', '2026-07-08T10:00:00Z')] })]);

    const res = await processRequests(config());

    expect(mAppendRetry).not.toHaveBeenCalled(); // no NEW gesture → the adopt lane never engaged
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', expect.stringContaining('request handled'), expect.any(String));
    expect(res.processed[0]?.plan).not.toMatch(/^adopt-gesture/);
  });

  it('caps adoptGestureSeen at 500, dropping the oldest', async () => {
    const existingSeen = Array.from({ length: 500 }, (_, i) => `GTM-BRIEF|old-${i}`);
    mGetLearnings.mockResolvedValue(learningsWithPending({ adoptGestureSeen: existingSeen }));
    mList.mockResolvedValue([briefTicket({ comments: [comment('adopt R-abc123', '2026-07-08T10:00:00Z')] })]);

    await processRequests(config());

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    const seen = content.adoptGestureSeen as string[];
    expect(seen).toHaveLength(500);
    expect(seen).not.toContain('GTM-BRIEF|old-0'); // oldest dropped
    expect(seen).toContain('GTM-BRIEF|2026-07-08T10:00:00Z'); // newest kept
  });

  it('a leading-keyword-only comment (mid-sentence mention) does not trigger — falls through to the ordinary planner', async () => {
    mGetLearnings.mockResolvedValue(learningsWithPending());
    mList.mockResolvedValue([briefTicket({ comments: [comment('I think we should adopt R-abc123 next quarter', '2026-07-08T10:00:00Z')] })]);

    await processRequests(config());

    expect(mAppendRetry).not.toHaveBeenCalled();
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', expect.stringContaining('request handled'), expect.any(String));
  });

  it('a brief ticket with ZERO gesture matches falls through to the planner but is NEVER transitioned (STATE TRAP applies to the fallthrough too)', async () => {
    mList.mockResolvedValue([briefTicket({ comments: [] })]);

    const res = await processRequests(config());

    expect(mTransition).not.toHaveBeenCalled(); // NOT moved to Done despite Daily Brief ∉ REQUEST_LIFECYCLE_STATES
    expect(res.processed[0]).toMatchObject({ keptInPlace: true, state: 'Daily Brief' });
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', expect.stringContaining('request handled'), expect.any(String));
  });

  it('adopt → unadopt → re-adopt round-trip: re-adopting also clears the id from unadoptedIds (reversibility)', async () => {
    // Run 1: adopt.
    mGetLearnings.mockResolvedValue(learningsWithPending());
    mList.mockResolvedValue([briefTicket({ comments: [comment('adopt R-abc123', '2026-07-08T10:00:00Z')] })]);
    await processRequests(config());
    let content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect(content.adoptedStrategy).toHaveLength(1);
    expect(content.unadoptedIds ?? []).toEqual([]);

    // Run 2: a fresh `unadopt` comment arrives; the active learnings now reflect run 1's write (the earlier
    // `adopt` comment is latched via its carried-forward adoptGestureSeen, so only the new comment engages).
    writtenBuilds = [];
    mGetLearnings.mockResolvedValue({ version: 4, content });
    mList.mockResolvedValue([
      briefTicket({ comments: [comment('adopt R-abc123', '2026-07-08T10:00:00Z'), comment('unadopt R-abc123', '2026-07-08T11:00:00Z')] }),
    ]);
    await processRequests(config());
    content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect(content.adoptedStrategy).toEqual([]);
    expect(content.unadoptedIds).toEqual(['R-abc123']);
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', 'PM — un-adopted ↩️', expect.stringContaining(REC_ID));

    // Run 3: re-adopt — must remove the id from unadoptedIds again (a manual re-adopt is always allowed).
    writtenBuilds = [];
    mGetLearnings.mockResolvedValue({ version: 5, content });
    mList.mockResolvedValue([
      briefTicket({
        comments: [
          comment('adopt R-abc123', '2026-07-08T10:00:00Z'),
          comment('unadopt R-abc123', '2026-07-08T11:00:00Z'),
          comment('adopt R-abc123', '2026-07-08T12:00:00Z'),
        ],
      }),
    ]);
    await processRequests(config());
    content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect(content.adoptedStrategy).toHaveLength(1);
    expect((content.adoptedStrategy as Array<{ id: string }>)[0]).toMatchObject({ id: REC_ID });
    expect(content.unadoptedIds).toEqual([]); // cleared on re-adopt
  });

  // Case-mismatch regressions: the /i regex parses a case-mangled id, but every ledger lookup is
  // exact-string against canonical ids, so without parse-time canonicalization an uppercase-hex adopt would
  // read "aged out" (and latch — never retried) and an uppercase-hex unadopt would post a success while the
  // REAL directive stayed binding, parking a garbage id in unadoptedIds.
  it('case-mangled `adopt R-ABC123` adopts the real R-abc123 rec; the confirmation shows the canonical id', async () => {
    mGetLearnings.mockResolvedValue(learningsWithPending());
    mList.mockResolvedValue([briefTicket({ comments: [comment('adopt R-ABC123', '2026-07-08T10:00:00Z')] })]);

    await processRequests(config());

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect((content.adoptedStrategy as Array<{ id: string }>)[0]).toMatchObject({ id: 'R-abc123', recommendation: 'Scale dirty-crm hooks' });
    const post = mPostWork.mock.calls.find((c: any) => c[1] === 'PM — adopted strategy ✅')!;
    expect(String(post[2])).toContain('R-abc123');
    expect(String(post[2])).not.toContain('R-ABC123');
  });

  it('case-mangled `unadopt r-abc123` un-adopts the REAL directive (no ghost unadoptedIds entry, no false success)', async () => {
    mGetLearnings.mockResolvedValue(
      learningsWithPending({ adoptedStrategy: [{ id: REC_ID, recommendation: 'Scale dirty-crm hooks', supportingData: 'converts well', adoptedAt: '2026-07-01T00:00:00Z', ticket: 'GTM-OLD' }] }),
    );
    mList.mockResolvedValue([briefTicket({ comments: [comment('unadopt r-abc123', '2026-07-08T10:00:00Z')] })]);

    await processRequests(config());

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect(content.adoptedStrategy).toEqual([]); // the real directive is actually gone
    expect(content.unadoptedIds).toEqual(['R-abc123']); // canonical — not the mangled 'r-abc123'
  });

  // Coaching hijack: a reject-reason label on the BRIEF ticket must not divert it into
  // the coaching branch (which would log a garbage BINDING lesson off the brief's own markdown AND
  // transition the brief to Done via the keptInPlace STATE TRAP).
  it('a brief ticket carrying BOTH a reject-reason label AND `request` is NOT coached — the gesture lane runs instead', async () => {
    const mHold = vi.spyOn(Coordinator.prototype, 'holdTicket').mockResolvedValue(undefined);
    mGetLearnings.mockResolvedValue(learningsWithPending());
    mList.mockResolvedValue([
      briefTicket({
        labels: [
          { id: 'lbl_request', name: 'request' },
          { id: 'lbl_hall', name: 'hallucination' },
        ],
        comments: [comment('adopt R-abc123', '2026-07-08T10:00:00Z')],
      }),
    ]);

    const res = await processRequests(config());

    // the gesture was processed…
    expect(writtenBuilds).toHaveLength(1);
    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect(content.adoptedStrategy).toHaveLength(1);
    expect(writtenBuilds[0]!.summary).toMatch(/^adopt-gesture/);
    // …and NO coaching ran: no lesson, no PM diagnosis call, no terminal routing, no transition
    expect(content.operatorCoaching).toBeUndefined();
    expect(mRunAgent).not.toHaveBeenCalled();
    expect(mHold).not.toHaveBeenCalled();
    expect(mTransition).not.toHaveBeenCalled();
    // close-out: `request` stripped, the stray reject label LEFT in place for the operator to clean up
    expect(mSetLabels).toHaveBeenCalledWith('iss_brief', ['lbl_hall']);
    expect(res.processed[0]!.plan).toMatch(/^adopt-gesture/);
  });

  // The latch must ALSO filter inside the CAS callback (the pre-read is only a fast path): a failed/stale
  // pre-read or two overlapping runs must not re-post confirmations for comments the freshest parent
  // already latched. State is safe either way (membership no-ops); the risk is a confirmation storm.
  it('LATCH RACE (all latched): parent already latched though the pre-read missed it → no outcomes, no posts, no write', async () => {
    mGetLearnings
      .mockResolvedValueOnce(learningsWithPending()) // the pre-read fast path: stale — no latch visible
      .mockResolvedValue(learningsWithPending({ adoptGestureSeen: ['GTM-BRIEF|2026-07-08T10:00:00Z'] })); // the CAS parent: latched
    mList.mockResolvedValue([briefTicket({ comments: [comment('adopt R-abc123', '2026-07-08T10:00:00Z')] })]);

    const res = await processRequests(config());

    expect(writtenBuilds).toHaveLength(0); // the build callback returned null — no write, no version bump
    expect(mPostWork).not.toHaveBeenCalled(); // zero confirmations — no storm
    expect(mSetLabels).toHaveBeenCalledWith('iss_brief', []); // still closes out (strips `request`)
    expect(mTransition).not.toHaveBeenCalled();
    expect(res.processed[0]!.plan).toBe('adopt-gesture:already-latched');
  });

  it('LATCH RACE (partial overlap): only the genuinely-new comment produces an outcome + confirmation', async () => {
    const pendingRecs = [
      { id: 'R-111111', recommendation: 'first rec', supportingData: 'a' },
      { id: 'R-222222', recommendation: 'second rec', supportingData: 'b' },
    ];
    mGetLearnings
      .mockResolvedValueOnce({ version: 3, content: { pendingStrategyRecs: pendingRecs } }) // pre-read: stale, no latch
      .mockResolvedValue({
        version: 4,
        content: {
          pendingStrategyRecs: pendingRecs,
          // the freshest parent already reflects the FIRST comment's pass: latched + adopted
          adoptedStrategy: [{ id: 'R-111111', recommendation: 'first rec', supportingData: 'a', adoptedAt: '2026-07-08T09:01:00Z', ticket: 'GTM-BRIEF' }],
          adoptGestureSeen: ['GTM-BRIEF|2026-07-08T09:00:00Z'],
        },
      });
    mList.mockResolvedValue([
      briefTicket({ comments: [comment('adopt R-111111', '2026-07-08T09:00:00Z'), comment('adopt R-222222', '2026-07-08T10:00:00Z')] }),
    ]);

    await processRequests(config());

    expect(writtenBuilds).toHaveLength(1);
    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    const ids = (content.adoptedStrategy as Array<{ id: string }>).map((a) => a.id).sort();
    expect(ids).toEqual(['R-111111', 'R-222222']); // no duplicate R-111111 entry
    expect(content.adoptGestureSeen).toEqual(['GTM-BRIEF|2026-07-08T09:00:00Z', 'GTM-BRIEF|2026-07-08T10:00:00Z']);
    expect(mPostWork).toHaveBeenCalledTimes(1); // ONLY the new comment's confirmation
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', 'PM — adopted strategy ✅', expect.stringContaining('R-222222'));
  });

  // The cap-25 eviction silently demotes the evicted directive from binding back to
  // non-binding; pin the eviction AND the confirmation line that names it.
  it('CAP EVICTION: the 26th adopt evicts the OLDEST directive and the confirmation names the evicted id', async () => {
    const existing = Array.from({ length: 25 }, (_, i) => ({
      id: `R-${String(i).padStart(6, '0')}`,
      recommendation: `old directive ${i}`,
      supportingData: 's',
      adoptedAt: '2026-07-01T00:00:00Z',
      ticket: 'GTM-OLD',
    }));
    mGetLearnings.mockResolvedValue(learningsWithPending({ adoptedStrategy: existing }));
    mList.mockResolvedValue([briefTicket({ comments: [comment('adopt R-abc123', '2026-07-08T10:00:00Z')] })]);

    await processRequests(config());

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    const adopted = content.adoptedStrategy as Array<{ id: string }>;
    expect(adopted).toHaveLength(25); // capped
    expect(adopted.map((a) => a.id)).not.toContain('R-000000'); // oldest evicted
    expect(adopted[24]).toMatchObject({ id: REC_ID }); // newest-last
    const post = mPostWork.mock.calls.find((c: any) => c[1] === 'PM — adopted strategy ✅')!;
    expect(String(post[2])).toContain('R-000000'); // the evicted id is NAMED
    expect(String(post[2])).toContain('25-directive cap');
  });

  // An unadopt of a NEVER-adopted id is a preemptive veto: recorded (the future
  // auto-adopt lane must skip it) but the confirmation must not claim something was un-adopted.
  it('PREEMPTIVE VETO: unadopt of a never-adopted id records it without claiming it was adopted', async () => {
    mGetLearnings.mockResolvedValue(learningsWithPending()); // R-abc123 pending, nothing adopted
    mList.mockResolvedValue([briefTicket({ comments: [comment('unadopt R-abc123', '2026-07-08T10:00:00Z')] })]);

    await processRequests(config());

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect(content.unadoptedIds).toEqual(['R-abc123']); // veto recorded
    expect(content.adoptedStrategy).toEqual([]);
    const post = mPostWork.mock.calls.find((c: any) => c[1] === 'PM — un-adopted ↩️')!;
    expect(String(post[2])).toContain('was not adopted');
    expect(String(post[2])).toContain('auto-adopt');
    expect(String(post[2])).toContain(`adopt ${REC_ID}`); // the re-adopt path stays advertised
    expect(String(post[2])).not.toContain('no longer an adopted'); // never claim a removal that didn't happen
  });

  it('ACCEPTANCE: end-to-end adopt + request label; a second pass over the SAME (now-latched) comment writes nothing new for that gesture', async () => {
    mGetLearnings.mockResolvedValue(learningsWithPending());
    mList.mockResolvedValue([briefTicket({ comments: [comment('adopt R-abc123', '2026-07-08T10:00:00Z')] })]);

    const res1 = await processRequests(config());

    expect(writtenBuilds).toHaveLength(1);
    const content1 = writtenBuilds[0]!.content as Record<string, unknown>;
    expect(content1.adoptedStrategy).toHaveLength(1);
    expect(mPostWork).toHaveBeenCalledTimes(1);
    expect(mTransition).not.toHaveBeenCalled();
    expect(res1.processed[0]).toMatchObject({ keptInPlace: true, state: 'Daily Brief' });

    // A later pass sees the active learnings as run 1 left them (the comment's key is now in
    // adoptGestureSeen) — even presenting the identical ticket/comment again (e.g. the operator re-added
    // `request` to ask something new, and the old comment is still there, as Linear comments are permanent),
    // the adopt lane recognizes zero NEW gestures and neither re-writes adoptedStrategy nor re-posts the
    // "adopted strategy" confirmation.
    writtenBuilds = [];
    mPostWork.mockClear();
    mGetLearnings.mockResolvedValue({ version: 4, content: content1 });
    mList.mockResolvedValue([briefTicket({ comments: [comment('adopt R-abc123', '2026-07-08T10:00:00Z')] })]);

    await processRequests(config());

    expect(writtenBuilds).toHaveLength(0);
    expect(mPostWork).not.toHaveBeenCalledWith('iss_brief', 'PM — adopted strategy ✅', expect.anything());
  });
});

// ── Consolidation adoption (`adopt CONS-…` on the Morning Brief ticket) ──
// The CONS branch rides INSIDE applyAdoptGestures' single CAS append (mixed R-/CONS batches latch and
// order consistently). The load-bearing invariants: the apply rewrites operatorCoaching per the pending
// proposal (remove cited → archive → append generalized), NEVER touches operatorCoachingSeen (dedup
// history must survive or retired tickets replay their lessons), and a stale/mismatched CONS id reports
// aged-out instead of applying the wrong proposal.
describe('processRequests — consolidation adoption (`adopt CONS-…`)', () => {
  const briefTicket = (comments: Array<{ body: string; createdAt: string; userName: string }>): LabeledIssue => ({
    id: 'iss_brief',
    identifier: 'GTM-BRIEF',
    title: 'Morning Brief — 2026-07-12',
    body: '# Morning Brief — 2026-07-12',
    stateName: 'Daily Brief',
    priority: 0,
    labels: [{ id: 'lbl_request', name: 'request' }],
    comments,
    ...( {} as Partial<LabeledIssue>),
  });
  const comment = (body: string) => ({ body, createdAt: '2026-07-12T10:00:00Z', userName: 'operator' });
  const CONS_ID = 'CONS-abc123';
  const coachingLedger = () => [
    { at: '2026-07-01T00:00:00Z', ticket: 'GTM-10', category: 'qa-fail', agent: 'Drafter', rule: 'no em-dashes in subjects', rootCause: 'style', note: 'n1' },
    { at: '2026-07-02T00:00:00Z', ticket: 'GTM-11', category: 'qa-fail', agent: 'Drafter', rule: 'no em-dashes anywhere', rootCause: 'style', note: 'n2' },
    { at: '2026-07-03T00:00:00Z', ticket: 'GTM-12', category: 'stale-trigger', agent: 'SDR', rule: 'verify 2024 deals before citing', rootCause: 'stale', note: 'n3' },
    { at: '2026-07-04T00:00:00Z', ticket: 'GTM-13', category: 'hallucination', agent: 'AE', rule: 'untouched entry stays', rootCause: 'x', note: 'n4' },
  ];
  const seenLedger = ['GTM-10|qa-fail', 'GTM-11|qa-fail', 'GTM-12|stale-trigger', 'GTM-13|hallucination'];
  const pendingProposal = () => ({
    id: CONS_ID,
    merges: [{ replaces: ['GTM-10|qa-fail', 'GTM-11|qa-fail'], rule: 'never use em-dashes', rootCause: 'style tell' }],
    retires: ['GTM-12|stale-trigger'],
    rationale: 'duplicates + superseded',
    proposedAt: '2026-07-12T06:00:00Z',
  });
  const learningsWith = (extra: Record<string, unknown> = {}) => ({
    version: 9,
    content: {
      operatorCoaching: coachingLedger(),
      operatorCoachingSeen: seenLedger,
      pendingConsolidation: pendingProposal(),
      ...extra,
    },
  });

  beforeEach(() => {
    mGetLearnings.mockReset().mockResolvedValue(null);
    writtenBuilds = [];
    mAppendRetry.mockReset().mockImplementation(fakeAppendRetry);
  });

  it('adopt CONS-… applies the proposal: cited entries removed + archived, ONE generalized rule appended, pending cleared, SEEN LEDGER UNTOUCHED', async () => {
    mGetLearnings.mockResolvedValue(learningsWith());
    mList.mockResolvedValue([briefTicket([comment(`adopt ${CONS_ID}`)])]);

    await processRequests(config());

    expect(writtenBuilds).toHaveLength(1);
    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    const coaching = content.operatorCoaching as Array<Record<string, unknown>>;
    // The untouched entry survives; the 3 cited entries are gone; one generalized rule appended LAST.
    expect(coaching.map((e) => e.ticket)).toEqual(['GTM-13', CONS_ID]);
    const gen = coaching[1]!;
    expect(gen).toMatchObject({ category: 'consolidated', agent: 'all', rule: 'never use em-dashes' });
    expect(String(gen.note)).toContain('GTM-10|qa-fail');
    expect(String(gen.note)).toContain('GTM-11|qa-fail');
    // Archived, with provenance.
    const retired = content.retiredLessons as Array<Record<string, unknown>>;
    expect(retired.map((r) => r.ticket).sort()).toEqual(['GTM-10', 'GTM-11', 'GTM-12']);
    expect(retired.every((r) => r.via === CONS_ID)).toBe(true);
    // Cleared + latched.
    expect(content.pendingConsolidation).toBeNull();
    expect(content.adoptGestureSeen).toContain('GTM-BRIEF|2026-07-12T10:00:00Z');
    // THE dedup invariant: the seen ledger is byte-identical (retired tickets must not replay).
    expect(content.operatorCoachingSeen).toEqual(seenLedger);
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', 'PM — consolidation applied 🧹', expect.stringContaining(CONS_ID));
    expect(mTransition).not.toHaveBeenCalled(); // brief ticket never transitions
  });

  it('a stale/mismatched CONS id (superseded proposal) reports aged-out, changes nothing, still latches', async () => {
    mGetLearnings.mockResolvedValue(learningsWith());
    mList.mockResolvedValue([briefTicket([comment('adopt CONS-999999')])]);

    await processRequests(config());

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect((content.operatorCoaching as unknown[]).length).toBe(4); // untouched
    expect((content.pendingConsolidation as Record<string, unknown>).id).toBe(CONS_ID); // still pending
    expect(content.adoptGestureSeen).toContain('GTM-BRIEF|2026-07-12T10:00:00Z'); // latched anyway
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', expect.stringContaining("couldn't adopt"), expect.stringContaining('no pending consolidation proposal'));
  });

  it('unadopt CONS-… dismisses without applying: pending cleared, coaching + archive untouched', async () => {
    mGetLearnings.mockResolvedValue(learningsWith({ retiredLessons: [{ ticket: 'OLD', via: 'CONS-000000' }] }));
    mList.mockResolvedValue([briefTicket([comment(`unadopt ${CONS_ID}`)])]);

    await processRequests(config());

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect(content.pendingConsolidation).toBeNull();
    expect((content.operatorCoaching as unknown[]).length).toBe(4);
    expect((content.retiredLessons as unknown[]).length).toBe(1); // untouched
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', 'PM — consolidation dismissed ↩️', expect.stringContaining(CONS_ID));
  });

  it('a re-seen adopt CONS comment is fully idempotent: latched key ⇒ no write, no re-apply, no duplicate confirmation', async () => {
    mGetLearnings.mockResolvedValue(learningsWith({ adoptGestureSeen: ['GTM-BRIEF|2026-07-12T10:00:00Z'] }));
    mList.mockResolvedValue([briefTicket([comment(`adopt ${CONS_ID}`)])]);

    await processRequests(config());

    // Zero NEW gestures ⇒ the brief ticket falls through to the generic planner BY DESIGN (the operator
    // can still drop ordinary asks there); what must never happen is a re-apply of the proposal.
    expect(writtenBuilds).toHaveLength(0); // no learnings version bump — the proposal was not re-applied
    expect(mPostWork).not.toHaveBeenCalledWith(expect.anything(), 'PM — consolidation applied 🧹', expect.anything());
  });

  it('a MIXED batch (adopt R-… + adopt CONS-…) lands in ONE atomic append with both applied', async () => {
    mGetLearnings.mockResolvedValue(
      learningsWith({ pendingStrategyRecs: [{ id: 'R-abc123', recommendation: 'scale board-reporting hooks', supportingData: 'x' }] }),
    );
    mList.mockResolvedValue([
      briefTicket([
        { body: 'adopt R-abc123', createdAt: '2026-07-12T10:00:00Z', userName: 'operator' },
        { body: `adopt ${CONS_ID}`, createdAt: '2026-07-12T10:01:00Z', userName: 'operator' },
      ]),
    ]);

    await processRequests(config());

    expect(writtenBuilds).toHaveLength(1); // one CAS append for the whole batch
    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect((content.adoptedStrategy as Array<{ id: string }>)[0]?.id).toBe('R-abc123');
    expect(content.pendingConsolidation).toBeNull();
    expect((content.operatorCoaching as Array<Record<string, unknown>>).map((e) => e.ticket)).toEqual(['GTM-13', CONS_ID]);
  });
});

describe('applyConsolidationProposal — unit', () => {
  const entry = (ticket: string, category: string, rule = 'r') => ({ at: 't', ticket, category, agent: 'all', rule, rootCause: '', note: '' });

  it('a merge whose citations ALL vanished (cap eviction since proposal time) appends nothing — conservative', () => {
    const content = { operatorCoaching: [entry('GTM-1', 'qa-fail')] };
    const r = applyConsolidationProposal(
      content,
      { id: 'CONS-aaaaaa', merges: [{ replaces: ['GONE-1|x', 'GONE-2|x'], rule: 'generalized' }], retires: [] },
      '2026-07-12T00:00:00Z',
    );
    expect(r.generalized).toBe(0);
    expect(r.removed).toBe(0);
    expect(r.coaching).toHaveLength(1); // untouched
  });

  it('retiredLessons archive is capped at 100 (oldest evicted)', () => {
    const prior = Array.from({ length: 99 }, (_, i) => ({ ticket: `OLD-${i}`, via: 'CONS-000000' }));
    const content = {
      operatorCoaching: [entry('GTM-1', 'a'), entry('GTM-2', 'b'), entry('GTM-3', 'c')],
      retiredLessons: prior,
    };
    const r = applyConsolidationProposal(
      content,
      { id: 'CONS-bbbbbb', merges: [{ replaces: ['GTM-1|a', 'GTM-2|b'], rule: 'g' }], retires: ['GTM-3|c'] },
      'now',
    );
    expect(r.retired).toHaveLength(100); // 99 + 3 = 102 → capped
    expect(r.retired[0]).toMatchObject({ ticket: 'OLD-2' }); // the two oldest evicted
    expect(r.retired.at(-1)).toMatchObject({ ticket: 'GTM-3', via: 'CONS-bbbbbb' });
  });

  it('never mutates its inputs (CAS-callback purity)', () => {
    const content = { operatorCoaching: [entry('GTM-1', 'a'), entry('GTM-2', 'a')], retiredLessons: [{ ticket: 'OLD' }] };
    const snapshot = JSON.parse(JSON.stringify(content));
    applyConsolidationProposal(content, { id: 'CONS-cccccc', merges: [{ replaces: ['GTM-1|a', 'GTM-2|a'], rule: 'g' }], retires: [] }, 'now');
    expect(content).toEqual(snapshot);
  });
});

describe('processRequests — adopt CONS with NO pending proposal at all (flag never wrote one)', () => {
  beforeEach(() => {
    mGetLearnings.mockReset();
    writtenBuilds = [];
    mAppendRetry.mockReset().mockImplementation(fakeAppendRetry);
  });

  it('ages out harmlessly: nothing changes, the comment latches, a clear note posts', async () => {
    mGetLearnings.mockResolvedValue({
      version: 1,
      content: { operatorCoaching: [{ at: 't', ticket: 'GTM-1', category: 'qa-fail', agent: 'all', rule: 'r' }] },
    });
    mList.mockResolvedValue([
      {
        id: 'iss_brief', identifier: 'GTM-BRIEF', title: 'Morning Brief — 2026-07-12', body: '#',
        stateName: 'Daily Brief', priority: 0, labels: [{ id: 'lbl_request', name: 'request' }],
        comments: [{ body: 'adopt CONS-abc123', createdAt: '2026-07-12T10:00:00Z', userName: 'operator' }],
      } as LabeledIssue,
    ]);

    await processRequests(config());

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect((content.operatorCoaching as unknown[]).length).toBe(1); // untouched
    expect(content.retiredLessons).toBeUndefined(); // no archive invented
    expect(content.adoptGestureSeen).toContain('GTM-BRIEF|2026-07-12T10:00:00Z'); // latched
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', expect.stringContaining("couldn't adopt"), expect.stringContaining('no pending consolidation proposal'));
  });
});

// The auto-adopt lane in pipeline/brief.ts appends to the SAME adoptedStrategy list this lane
// caps; its local MAX_ADOPTED_STRATEGY_BRIEF (25) must never drift from the authoritative cap here.
describe('adoptedStrategy cap stays in sync across the two writers', () => {
  it('MAX_ADOPTED_STRATEGY is 25 (pipeline/brief.ts mirrors it as a local const)', async () => {
    const { MAX_ADOPTED_STRATEGY } = await import('./requests');
    expect(MAX_ADOPTED_STRATEGY).toBe(25);
  });
});

// Auto-adopt ↔ gesture seam — an AUTO-adopted entry (adoptedBy:'auto', no gesture ticket) must unadopt
// through the gesture lane exactly like a manually-adopted one: removed from adoptedStrategy, id latched
// into unadoptedIds (which is precisely what blocks the auto lane from ever re-adopting it).
describe('unadopt round-trip on an auto-adopted entry', () => {
  beforeEach(() => {
    mGetLearnings.mockReset();
    writtenBuilds = [];
    mAppendRetry.mockReset().mockImplementation(fakeAppendRetry);
  });

  it('unadopt R-… removes the auto entry and records the veto', async () => {
    const autoEntry = { id: 'R-abc123', recommendation: 'never use em-dashes', supportingData: 'auto-adopted: 5 drafts', adoptedAt: 't', ticket: null, class: 'mechanical', adoptedBy: 'auto', citedDraftEdits: ['de_1'] };
    mGetLearnings.mockResolvedValue({ version: 4, content: { adoptedStrategy: [autoEntry] } });
    mList.mockResolvedValue([
      {
        id: 'iss_brief', identifier: 'GTM-BRIEF', title: 'Morning Brief — 2026-07-13', body: '#',
        stateName: 'Daily Brief', priority: 0, labels: [{ id: 'lbl_request', name: 'request' }],
        comments: [{ body: 'unadopt R-abc123', createdAt: '2026-07-13T10:00:00Z', userName: 'operator' }],
      } as LabeledIssue,
    ]);

    await processRequests(config());

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect(content.adoptedStrategy).toEqual([]); // the auto entry is gone
    expect(content.unadoptedIds).toContain('R-abc123'); // the veto latch the auto lane consults
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', 'PM — un-adopted ↩️', expect.stringContaining('R-abc123'));
  });
});

// ── Experiment adoption (`adopt X-…` / `unadopt X-…`) ──
describe('processRequests — experiment gestures', () => {
  const briefT = (comments: Array<{ body: string; createdAt: string; userName: string }>): LabeledIssue => ({
    id: 'iss_brief', identifier: 'GTM-BRIEF', title: 'Morning Brief — 2026-07-14', body: '#',
    stateName: 'Daily Brief', priority: 0, labels: [{ id: 'lbl_request', name: 'request' }], comments,
  } as LabeledIssue);
  const c = (body: string) => ({ body, createdAt: '2026-07-14T10:00:00Z', userName: 'operator' });
  const X_ID = 'X-abc123';
  const expRec = { id: X_ID, recommendation: 'Test fintech-segment email hooks', supportingData: 's', kind: 'experiment', hypothesis: 'fintech email converts 2x', directive: 'prefer fintech email cells', targetCell: { channel: 'email', tier: 'A' }, sampleTarget: 15 };

  beforeEach(() => {
    mGetLearnings.mockReset();
    writtenBuilds = [];
    mAppendRetry.mockReset().mockImplementation(fakeAppendRetry);
  });

  it('adopt X-… ACTIVATES the experiment from a kind:experiment pending rec (flag on), clearing any prior veto', async () => {
    mGetLearnings.mockResolvedValue({ version: 1, content: { pendingStrategyRecs: [expRec], unadoptedIds: [X_ID] } });
    mList.mockResolvedValue([briefT([c(`adopt ${X_ID}`)])]);

    await processRequests({ ...config(), experimentsEnabled: true });

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    const exps = content.experiments as Array<Record<string, unknown>>;
    expect(exps).toHaveLength(1);
    expect(exps[0]).toMatchObject({ id: X_ID, hypothesis: 'fintech email converts 2x', directive: 'prefer fintech email cells', targetCell: { channel: 'email', tier: 'A' }, sampleTarget: 15, status: 'active', ticket: 'GTM-BRIEF' });
    expect(content.unadoptedIds).toEqual([]); // manual adopt clears the veto
    expect(content.adoptedStrategy ?? []).toEqual([]); // experiments do NOT land in adoptedStrategy
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', 'PM — experiment activated 🧪', expect.stringContaining(X_ID));
  });

  it('flag OFF: adopt X-… refuses with a clear note, activates nothing, still latches', async () => {
    mGetLearnings.mockResolvedValue({ version: 1, content: { pendingStrategyRecs: [expRec] } });
    mList.mockResolvedValue([briefT([c(`adopt ${X_ID}`)])]);

    await processRequests(config()); // experimentsEnabled defaults false

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect(content.experiments).toBeUndefined();
    expect(content.adoptGestureSeen).toContain('GTM-BRIEF|2026-07-14T10:00:00Z');
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', expect.stringContaining("couldn't adopt"), expect.stringContaining('GTM_EXPERIMENTS'));
  });

  it('the 5-active cap refuses a 6th (readouts stay readable)', async () => {
    const five = Array.from({ length: 5 }, (_, i) => ({ id: `X-00000${i}`, hypothesis: 'h', directive: 'd', targetCell: {}, sampleTarget: 10, status: 'active', adoptedAt: 't', ticket: 'T' }));
    mGetLearnings.mockResolvedValue({ version: 1, content: { pendingStrategyRecs: [expRec], experiments: five } });
    mList.mockResolvedValue([briefT([c(`adopt ${X_ID}`)])]);

    await processRequests({ ...config(), experimentsEnabled: true });

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect((content.experiments as unknown[] | undefined) ?? five).toHaveLength(5); // unchanged
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', expect.stringContaining("couldn't adopt"), expect.stringContaining('5 experiments are already active'));
  });

  it('unadopt X-… CONCLUDES an active experiment (record kept, veto latched)', async () => {
    const active = { id: X_ID, hypothesis: 'h', directive: 'd', targetCell: {}, sampleTarget: 10, status: 'active', adoptedAt: 't', ticket: 'T' };
    mGetLearnings.mockResolvedValue({ version: 1, content: { experiments: [active] } });
    mList.mockResolvedValue([briefT([c(`unadopt ${X_ID}`)])]);

    await processRequests({ ...config(), experimentsEnabled: true });

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    const exps = content.experiments as Array<Record<string, unknown>>;
    expect(exps[0]).toMatchObject({ id: X_ID, status: 'concluded' });
    expect(exps[0]!.concludedAt).toBeDefined();
    expect(content.unadoptedIds).toContain(X_ID);
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', 'PM — experiment concluded 🧪', expect.stringContaining(X_ID));
  });

  it('adopt X-… with no matching pending experiment rec ages out (an R-only rec with that id does not qualify)', async () => {
    mGetLearnings.mockResolvedValue({ version: 1, content: { pendingStrategyRecs: [{ id: X_ID, recommendation: 'not an experiment', supportingData: 's' }] } });
    mList.mockResolvedValue([briefT([c(`adopt ${X_ID}`)])]);

    await processRequests({ ...config(), experimentsEnabled: true });

    const content = writtenBuilds[0]!.content as Record<string, unknown>;
    expect(content.experiments).toBeUndefined();
    expect(mPostWork).toHaveBeenCalledWith('iss_brief', expect.stringContaining("couldn't adopt"), expect.anything());
  });
});

// recentOperatorComments — the AGENT_HEADING-filtered window planRequest's `operatorComments` field uses
// (both the label lane's default 5-comment window, and the PM Review queue's `sinceIso` "everything since
// the PM's last post" window).
describe('recentOperatorComments — unit', () => {
  const issue = (comments: Array<{ body: string; createdAt: string }>): LabeledIssue => ({
    id: 'i', identifier: 'GTM-1', title: 't', body: 'body', stateName: 'PM Review', priority: 2, labels: [],
    comments: comments.map((c) => ({ ...c, userName: 'x' })),
  });

  it('drops agent posts, keeps operator comments oldest-first, no ticket body', () => {
    const s = recentOperatorComments(issue([
      { body: 'first ask', createdAt: '2026-01-01T00:00:00Z' },
      { body: '**PM — answered**', createdAt: '2026-01-02T00:00:00Z' },
      { body: 'second ask', createdAt: '2026-01-03T00:00:00Z' },
    ]));
    expect(s).toBe('first ask\n\nsecond ask');
  });

  it('default window (no sinceIso): the newest 5 comments only', () => {
    const comments = Array.from({ length: 7 }, (_, i) => ({ body: `c${i}`, createdAt: `2026-01-0${i + 1}T00:00:00Z` }));
    const s = recentOperatorComments(issue(comments));
    expect(s).toBe('c2\n\nc3\n\nc4\n\nc5\n\nc6'); // the 5 newest (c2..c6), oldest-first
  });

  it('sinceIso window: ALL matching comments strictly newer than it — no count cap', () => {
    const comments = Array.from({ length: 8 }, (_, i) => ({ body: `c${i}`, createdAt: `2026-01-0${i + 1}T00:00:00Z` }));
    const s = recentOperatorComments(issue(comments), { sinceIso: '2026-01-02T00:00:00Z' }); // after c1
    expect(s).toBe('c2\n\nc3\n\nc4\n\nc5\n\nc6\n\nc7');
  });

  it("sinceIso '' (never posted before) includes every operator comment", () => {
    const comments = Array.from({ length: 6 }, (_, i) => ({ body: `c${i}`, createdAt: `2026-01-0${i + 1}T00:00:00Z` }));
    const s = recentOperatorComments(issue(comments), { sinceIso: '' });
    expect(s.split('\n\n')).toEqual(['c0', 'c1', 'c2', 'c3', 'c4', 'c5']);
  });

  it('caps at capChars', () => {
    const s = recentOperatorComments(issue([{ body: 'x'.repeat(5000), createdAt: '2026-01-01T00:00:00Z' }]), { capChars: 100 });
    expect(s).toHaveLength(100);
  });
});

describe('processRequests — GTM_PM_REVIEW_QUEUE (the PM Review Linear column worked as a queue)', () => {
  beforeEach(() => {
    // Most PM Review scenarios below have no lead behind the card and no learning writes; tests that need
    // otherwise override these explicitly. (vi.restoreAllMocks() in the outer beforeEach can drop the
    // module-factory resolved values, so this mirrors the "mistake coaching" describe's own re-arm.)
    mGetContact.mockResolvedValue(null);
    mContactDrafts.mockResolvedValue([]);
    writtenBuilds = [];
    mAppendRetry.mockReset().mockImplementation(fakeAppendRetry);
  });

  describe('flag gating', () => {
    it('flag OFF: listPmReviewCards is never called; pmReview summary stays empty', async () => {
      mList.mockResolvedValue([]);
      const res = await processRequests(config());
      expect(mListPmReview).not.toHaveBeenCalled();
      expect(res.pmReview).toEqual({ processed: [], skippedGesture: 0 });
    });

    it('flag ON, no cards: listPmReviewCards IS called; nothing to do', async () => {
      mListPmReview.mockResolvedValue([]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mListPmReview).toHaveBeenCalledOnce();
      expect(res.pmReview).toEqual({ processed: [], skippedGesture: 0 });
    });
  });

  describe('explicit-ask selection: operator newest vs. agent newest', () => {
    it('operator comment newer than the last agent post → planned + posted as an ask', async () => {
      mListPmReview.mockResolvedValue([pmCard({ comments: [agentComment('answered', '2026-01-01T00:00:00Z'), opComment('please check the trigger', '2026-01-02T00:00:00Z')] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).toHaveBeenCalledWith('pm_1', expect.stringContaining('request handled'), expect.any(String));
      expect(res.pmReview.processed).toEqual([{ identifier: 'GTM-9', title: 'Northwind Labs — lead card', kind: 'ask', summary: 'research' }]);
    });

    it('agent post newer than the operator comment → already answered, no post', async () => {
      mListPmReview.mockResolvedValue([pmCard({ comments: [opComment('please check the trigger', '2026-01-01T00:00:00Z'), agentComment('answered', '2026-01-02T00:00:00Z')] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).not.toHaveBeenCalled();
      expect(res.pmReview.processed).toHaveLength(0);
    });

    it('no agent post exists at all + an operator comment → treated as an ask', async () => {
      mListPmReview.mockResolvedValue([pmCard({ comments: [opComment('please check the trigger', '2026-01-01T00:00:00Z')] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(res.pmReview.processed[0]).toMatchObject({ kind: 'ask' });
    });

    it('a TIE (equal timestamps) is not "strictly newer" — no ask, no triage (there IS a comment), nothing happens', async () => {
      mListPmReview.mockResolvedValue([pmCard({ comments: [opComment('please check', '2026-01-01T00:00:00Z'), agentComment('answered', '2026-01-01T00:00:00Z')] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).not.toHaveBeenCalled();
      expect(res.pmReview.processed).toHaveLength(0);
      expect(res.pmReview.skippedGesture).toBe(0);
    });

    it('unclear (empty plan) posts a clarification note without needing `request`-label close-out', async () => {
      nextPlan = { understanding: 'too vague', steps: [] };
      mListPmReview.mockResolvedValue([pmCard({ comments: [opComment('do the thing', '2026-01-01T00:00:00Z')] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).toHaveBeenCalledWith('pm_1', 'PM — needs clarification ❓', expect.stringContaining('too vague'));
      expect(res.pmReview.processed[0]).toMatchObject({ kind: 'ask', summary: 'unclear: too vague' });
    });
  });

  describe('gesture exclusion — the newest operator comment IS a gesture: skipped silently (owned by approvals)', () => {
    const cases: Array<[string, string]> = [
      ['approve', 'approve'],
      ['hold', 'hold'],
      ['positive (outcome)', 'positive'],
      ['meeting (outcome)', 'meeting'],
      ['linkedin-sent', 'linkedin-sent'],
      ['disp-close', 'disp-close'],
      ['disp-timeout w/ override', 'disp-timeout 90d'],
      ['disp-multithread', 'disp-multithread'],
      ['adopt (strategy)', 'adopt R-abc123'],
      ['unadopt (strategy)', 'unadopt R-abc123'],
    ];
    it.each(cases)('%s → skipped, never planned', async (_label, body) => {
      mListPmReview.mockResolvedValue([pmCard({ comments: [opComment(body, '2026-01-01T00:00:00Z')] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).not.toHaveBeenCalled();
      expect(res.pmReview.processed).toHaveLength(0);
      expect(res.pmReview.skippedGesture).toBe(1);
    });

    it('a gesture body wrapped in bold/emphasis is still recognized (tolerant strip, mirrors approvals.ts)', async () => {
      mListPmReview.mockResolvedValue([pmCard({ comments: [opComment('**approve** — looks good', '2026-01-01T00:00:00Z')] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(res.pmReview.skippedGesture).toBe(1);
    });

    it('prose that merely MENTIONS a keyword mid-sentence is NOT a gesture — it is a real ask', async () => {
      mListPmReview.mockResolvedValue([pmCard({ comments: [opComment('we should approve this once the trigger is fresher', '2026-01-01T00:00:00Z')] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(res.pmReview.skippedGesture).toBe(0);
      expect(res.pmReview.processed[0]).toMatchObject({ kind: 'ask' });
    });
  });

  describe('coaching-label routing', () => {
    it('a reject-reason label runs the SAME coaching path as the `request`-label lane, instead of the ask planner', async () => {
      mRunAgent.mockReset().mockImplementation(async (a: any) =>
        a?.agent === 'pm' ? { offendingAgent: 'Drafter', rootCause: 'made it up', rule: 'never fabricate a partnership', disposition: 'none' } : { result: 'ok', sources: [] },
      );
      mListPmReview.mockResolvedValue([pmCard({ labels: [{ id: 'lbl_hall', name: 'hallucination' }], comments: [opComment('this partnership never happened', '2026-01-01T00:00:00Z')] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).toHaveBeenCalledWith('pm_1', expect.stringContaining('logged this lesson'), expect.stringContaining('never fabricate a partnership'));
      expect(res.pmReview.processed[0]).toMatchObject({ kind: 'coaching' });
      // recency is the ONLY latch here — never transitioned, never label-touched (unlike a cancel disposition).
      expect(mTransition).not.toHaveBeenCalled();
      expect(mSetLabels).not.toHaveBeenCalled();
    });

    it('coaching runs even when the newest comment ALSO looks like a gesture keyword (coaching wins — checked first)', async () => {
      mRunAgent.mockReset().mockImplementation(async (a: any) =>
        a?.agent === 'pm' ? { offendingAgent: 'QA', rootCause: 'x', rule: 'y', disposition: 'none' } : { result: 'ok', sources: [] },
      );
      mListPmReview.mockResolvedValue([pmCard({ labels: [{ id: 'lbl_qa', name: 'qa-fail' }], comments: [opComment('hold on — this is wrong, the Drafter fabricated it', '2026-01-01T00:00:00Z')] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(res.pmReview.processed[0]).toMatchObject({ kind: 'coaching' });
      expect(res.pmReview.skippedGesture).toBe(0);
    });

    it('a coaching diagnosis failure leaves the card untouched (a gap, no transition, no post)', async () => {
      mRunAgent.mockReset().mockRejectedValue(new Error('model down'));
      mListPmReview.mockResolvedValue([pmCard({ labels: [{ id: 'lbl_hall', name: 'hallucination' }], comments: [opComment('made up', '2026-01-01T00:00:00Z')] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mTransition).not.toHaveBeenCalled();
      expect(res.pmReview.processed).toHaveLength(0);
      expect(res.gaps.some((g) => /coaching failed/.test(g))).toBe(true);
    });
  });

  describe('implicit triage — zero operator comments, past the grace, no prior triage post', () => {
    it('runs ONE analysis step with leadContext and posts a triage note', async () => {
      mCardContext.mockResolvedValue({ id: 'c1', company: 'Acme', contactName: 'Sam', title: 'VP', tier: 'A', channel: 'email' });
      mListPmReview.mockResolvedValue([pmCard({ updatedAt: '2020-01-01T00:00:00Z', comments: [] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      const analystCall = mRunAgent.mock.calls.find((c: any) => c[0]?.agent === 'analyst');
      expect(analystCall).toBeDefined();
      const input = JSON.parse((analystCall![0] as any).input);
      expect(input.task).toContain('PM triage');
      expect(input.leadContext).toMatchObject({ company: 'Acme', tier: 'A' });
      expect(mPostWork).toHaveBeenCalledWith('pm_1', 'PM — review triage 🔎', expect.any(String));
      expect(res.pmReview.processed[0]).toMatchObject({ kind: 'triage' });
    });

    it('within the grace window (recently touched) → no triage yet', async () => {
      mListPmReview.mockResolvedValue([pmCard({ updatedAt: new Date().toISOString(), comments: [] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).not.toHaveBeenCalled();
      expect(res.pmReview.processed).toHaveLength(0);
    });

    it('a missing/invalid updatedAt never triages (conservative default, not a crash)', async () => {
      mListPmReview.mockResolvedValue([pmCard({ updatedAt: undefined, comments: [] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).not.toHaveBeenCalled();
      expect(res.pmReview.processed).toHaveLength(0);
    });

    it('ONE-TIME LATCH: a prior triage post is never re-posted, even though comments are still zero', async () => {
      mListPmReview.mockResolvedValue([pmCard({ updatedAt: '2020-01-01T00:00:00Z', comments: [{ body: '**PM — review triage 🔎**\n\nlooks fine, approve when ready', createdAt: '2020-06-01T00:00:00Z', userName: null }] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).not.toHaveBeenCalled();
      expect(res.pmReview.processed).toHaveLength(0);
      expect(mRunAgent.mock.calls.find((c: any) => c[0]?.agent === 'analyst')).toBeUndefined();
    });

    it('a triage post failure is a gap, not a crash', async () => {
      mPostWork.mockResolvedValue(false);
      mListPmReview.mockResolvedValue([pmCard({ updatedAt: '2020-01-01T00:00:00Z', comments: [] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(res.pmReview.processed).toHaveLength(0);
      expect(res.gaps.some((g) => /triage post failed/.test(g))).toBe(true);
    });
  });

  describe('planRequest context (leadContext + operatorComments) reaches BOTH lanes', () => {
    it('PM Review explicit-ask: operatorComments = the ask window; leadContext carries the active draft', async () => {
      mCardContext.mockResolvedValue({ id: 'c1', company: 'Acme', contactName: 'Sam', title: 'VP', tier: 'A', channel: 'email' });
      mContactDrafts.mockResolvedValue([{ id: 'd1', contactId: 'c1', apolloContactId: null, contactName: 'Sam', company: 'Acme', ticketId: 'pm_1', channel: 'email', variantId: 'v1', subject: 'Hi', body: 'draft body', reviewStatus: 'pending' }]);
      mListPmReview.mockResolvedValue([pmCard({ comments: [opComment('please check the trigger', '2026-01-01T00:00:00Z')] })]);
      await processRequests({ ...config(), pmReviewQueueEnabled: true });
      const pmCall = JSON.parse((mRunAgent.mock.calls.find((c: any) => c[0]?.agent === 'pm')![0] as any).input);
      expect(pmCall.operatorComments).toContain('please check the trigger');
      expect(pmCall.leadContext).toMatchObject({ company: 'Acme', contact: 'Sam', title: 'VP', boardState: 'PM Review', tier: 'A', channel: 'email' });
      expect(pmCall.leadContext.activeDrafts).toEqual([{ channel: 'email', variantId: 'v1', subject: 'Hi', disposition: 'pending' }]);
      expect(pmCall.task).toContain('leadContext');
    });

    it('label lane, flag ON + a resolvable contact + an operator comment: planRequest gets BOTH fields too', async () => {
      mCardContext.mockResolvedValue({ id: 'c1', company: 'Acme', contactName: 'Sam', title: 'VP', tier: 'B', channel: 'linkedin' });
      mList.mockResolvedValue([reqIn('In Sequence', { comments: [opComment('actually, focus on the pricing angle', '2026-01-01T00:00:00Z')] })]);
      await processRequests({ ...config(), pmReviewQueueEnabled: true });
      const pmCall = JSON.parse((mRunAgent.mock.calls.find((c: any) => c[0]?.agent === 'pm')![0] as any).input);
      expect(pmCall.operatorComments).toContain('pricing angle');
      expect(pmCall.leadContext).toMatchObject({ company: 'Acme', tier: 'B' });
    });

    it('label lane, flag OFF: neither field is present — the prompt is byte-identical, no extra Supabase read', async () => {
      mCardContext.mockResolvedValue({ id: 'c1', company: 'Acme', contactName: 'Sam', title: 'VP', tier: 'B', channel: 'linkedin' });
      mList.mockResolvedValue([reqIn('In Sequence', { comments: [opComment('actually, focus on the pricing angle', '2026-01-01T00:00:00Z')] })]);
      await processRequests(config()); // flag off
      const pmCall = JSON.parse((mRunAgent.mock.calls.find((c: any) => c[0]?.agent === 'pm')![0] as any).input);
      expect(pmCall.leadContext).toBeUndefined();
      expect(pmCall.operatorComments).toBeUndefined();
      expect(pmCall.task).not.toContain('leadContext');
      expect(mCardContext).not.toHaveBeenCalled();
    });

    it('label lane, flag ON but no resolvable contact + no comments: both fields omitted (no false context)', async () => {
      mCardContext.mockResolvedValue(null);
      mList.mockResolvedValue([reqIn('In Sequence')]); // no comments (reqIn default)
      await processRequests({ ...config(), pmReviewQueueEnabled: true });
      const pmCall = JSON.parse((mRunAgent.mock.calls.find((c: any) => c[0]?.agent === 'pm')![0] as any).input);
      expect(pmCall.leadContext).toBeUndefined();
      expect(pmCall.operatorComments).toBeUndefined();
    });
  });

  describe('failed-post retry semantics', () => {
    it('a failed deliverable post leaves the card untouched: no processed entry, a gap, retried next pass', async () => {
      mPostWork.mockResolvedValue(false);
      mListPmReview.mockResolvedValue([pmCard({ comments: [opComment('please check the trigger', '2026-01-01T00:00:00Z')] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(res.pmReview.processed).toHaveLength(0);
      expect(res.gaps.some((g) => /deliverable failed to post/.test(g))).toBe(true);
    });

    it('a step failure (transient) leaves the card untouched — never posts a partial deliverable', async () => {
      mRunAgent.mockReset().mockImplementation(async (a: any) => {
        if (a?.agent === 'pm') return nextPlan;
        throw new Error('sdr down');
      });
      mListPmReview.mockResolvedValue([pmCard({ comments: [opComment('please check the trigger', '2026-01-01T00:00:00Z')] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).not.toHaveBeenCalled();
      expect(res.pmReview.processed).toHaveLength(0);
      expect(res.gaps.some((g) => /step 'research' failed/.test(g))).toBe(true);
    });
  });

  describe('the card is NEVER transitioned or label-touched (recency is the only latch)', () => {
    it('across an ask AND a triage pass in the same run, transition()/setLabels() are never called', async () => {
      mListPmReview.mockResolvedValue([
        pmCard({ id: 'pm_ask', identifier: 'GTM-9', comments: [opComment('please check', '2026-01-01T00:00:00Z')] }),
        pmCard({ id: 'pm_triage', identifier: 'GTM-10', updatedAt: '2020-01-01T00:00:00Z', comments: [] }),
      ]);
      await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mTransition).not.toHaveBeenCalled();
      expect(mSetLabels).not.toHaveBeenCalled();
    });
  });

  // The coaching branch (case 1) latches on its own "logged this lesson" post — without it, runCoaching
  // (a fresh PM diagnose call + a duplicate "logged this lesson" post) would re-run on EVERY pass for as
  // long as the reject-reason label sat on the card.
  describe('coaching latch (case 1)', () => {
    it('LATCHED: an existing "logged this lesson" post with no newer operator comment → zero agent calls, zero posts', async () => {
      mListPmReview.mockResolvedValue([
        pmCard({
          labels: [{ id: 'lbl_hall', name: 'hallucination' }],
          comments: [opComment('this partnership never happened', '2026-01-01T00:00:00Z'), agentComment('logged this lesson 📒', '2026-01-01T01:00:00Z')],
        }),
      ]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mRunAgent).not.toHaveBeenCalled();
      expect(mPostWork).not.toHaveBeenCalled();
      expect(res.pmReview.processed).toHaveLength(0);
      expect(res.pmReview.skippedGesture).toBe(0);
    });

    it('a NEW operator comment after the lesson was logged re-triggers coaching (a legitimate follow-up)', async () => {
      mRunAgent.mockReset().mockImplementation(async (a: any) => (a?.agent === 'pm' ? { offendingAgent: 'Drafter', rootCause: 'x', rule: 'y', disposition: 'none' } : { result: 'ok', sources: [] }));
      mListPmReview.mockResolvedValue([
        pmCard({
          labels: [{ id: 'lbl_hall', name: 'hallucination' }],
          comments: [agentComment('logged this lesson 📒', '2026-01-01T00:00:00Z'), opComment('actually there is more context', '2026-01-02T00:00:00Z')],
        }),
      ]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(res.pmReview.processed[0]).toMatchObject({ kind: 'coaching' });
    });

    it('a reject label mistagged onto the Morning Brief ticket never coaches (mirrors the label lane\'s isBriefTicket guard)', async () => {
      mListPmReview.mockResolvedValue([
        pmCard({ title: 'Morning Brief — 2026-08-11', labels: [{ id: 'lbl_hall', name: 'hallucination' }], comments: [opComment('this is wrong', '2026-01-01T00:00:00Z')] }),
      ]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).not.toHaveBeenCalledWith('pm_1', expect.stringContaining('logged this lesson'), expect.any(String));
      // falls through to the ordinary ask branch instead — the comment isn't a gesture, so it gets planned/answered.
      expect(res.pmReview.processed[0]).toMatchObject({ kind: 'ask' });
    });
  });

  // A card carrying BOTH `request` and PM-Review-column membership must not be worked by BOTH lanes in the
  // SAME pass — that would double the agent spend and post a duplicate deliverable.
  describe('same-pass double-handling (touchedThisRun)', () => {
    it('a card the label lane already worked this pass is skipped entirely by the PM Review queue', async () => {
      const dual = reqIn('PM Review', { id: 'dual_1', comments: [opComment('please check X', '2026-01-01T00:00:00Z')] });
      mList.mockResolvedValue([dual]);
      mListPmReview.mockResolvedValue([{ ...dual, updatedAt: '2020-01-01T00:00:00Z' }]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      const postsForDual = mPostWork.mock.calls.filter((c: any) => c[0] === 'dual_1');
      expect(postsForDual).toHaveLength(1); // the label lane's post ONLY — the PM Review pass never touched it
      expect(res.pmReview.processed).toHaveLength(0);
    });
  });

  // Cases (1)/(2) are bounded per pass — otherwise a large PM-Review backlog would fire one agent call per
  // card in a single cron container.
  describe('per-pass caps', () => {
    it('MAX_PM_REVIEW_WORKED (8) caps asks+coaching combined per pass — the rest defer to the next hourly pass', async () => {
      const cards = Array.from({ length: 9 }, (_, i) => pmCard({ id: `c${i}`, identifier: `GTM-${i}`, comments: [opComment('please check', '2026-01-01T00:00:00Z')] }));
      mListPmReview.mockResolvedValue(cards);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(res.pmReview.processed.filter((p) => p.kind === 'ask')).toHaveLength(8);
    });

    it('MAX_PM_REVIEW_TRIAGE (3) caps triage notes per pass', async () => {
      const cards = Array.from({ length: 4 }, (_, i) => pmCard({ id: `t${i}`, identifier: `GTM-${i}`, updatedAt: '2020-01-01T00:00:00Z', comments: [] }));
      mListPmReview.mockResolvedValue(cards);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(res.pmReview.processed.filter((p) => p.kind === 'triage')).toHaveLength(3);
    });
  });

  // The triage step must see the card's own title/body (and the lead content when a contact resolves) —
  // otherwise the Analyst has nothing real to assess.
  describe('triage step content', () => {
    it("passes the card's own title/body to the Analyst", async () => {
      mListPmReview.mockResolvedValue([pmCard({ updatedAt: '2020-01-01T00:00:00Z', comments: [], title: 'Fernway Analytics — lead card', body: 'dossier: raised Series B, VP eng contact' })]);
      await processRequests({ ...config(), pmReviewQueueEnabled: true });
      const analystCall = mRunAgent.mock.calls.find((c: any) => c[0]?.agent === 'analyst');
      const input = JSON.parse((analystCall![0] as any).input);
      expect(input.card).toEqual({ title: 'Fernway Analytics — lead card', body: 'dossier: raised Series B, VP eng contact' });
    });

    it('leadContext carries the account trigger, when resolvable', async () => {
      mCardContext.mockResolvedValue({ id: 'c1', company: 'Acme', contactName: 'Sam', title: 'VP', tier: 'A', channel: 'email', trigger: 'raised Series B' });
      mListPmReview.mockResolvedValue([pmCard({ updatedAt: '2020-01-01T00:00:00Z', comments: [] })]);
      await processRequests({ ...config(), pmReviewQueueEnabled: true });
      const analystCall = mRunAgent.mock.calls.find((c: any) => c[0]?.agent === 'analyst');
      const input = JSON.parse((analystCall![0] as any).input);
      expect(input.leadContext).toMatchObject({ trigger: 'raised Series B' });
    });

    it('no lead AND an empty ticket body → skipped silently (no post, no Analyst call, no fabricated recommendation)', async () => {
      mCardContext.mockResolvedValue(null);
      mListPmReview.mockResolvedValue([pmCard({ updatedAt: '2020-01-01T00:00:00Z', comments: [], body: '' })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).not.toHaveBeenCalled();
      expect(res.pmReview.processed).toHaveLength(0);
      expect(mRunAgent.mock.calls.find((c: any) => c[0]?.agent === 'analyst')).toBeUndefined();
    });
  });

  // The ask-handling deliverable's own createdAt lands AFTER planning + worker steps run (up to minutes) —
  // an operator comment landing in that window would be silently swallowed on the next pass. Stamping the
  // TRUE snapshot cutoff into the post and reading it back closes that window.
  describe('post-then-latch race', () => {
    it('the ask-handling deliverable carries the answered-through marker', async () => {
      mListPmReview.mockResolvedValue([pmCard({ comments: [opComment('please check the trigger', '2026-01-05T00:00:00Z')] })]);
      await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).toHaveBeenCalledWith('pm_1', expect.stringContaining('request handled'), expect.stringContaining('_Answered comments through 2026-01-05T00:00:00Z_'));
    });

    it('the clarification post ALSO carries the marker (the same race applies to an unclear ask)', async () => {
      nextPlan = { understanding: 'too vague', steps: [] };
      mListPmReview.mockResolvedValue([pmCard({ comments: [opComment('do the thing', '2026-01-05T00:00:00Z')] })]);
      await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).toHaveBeenCalledWith('pm_1', 'PM — needs clarification ❓', expect.stringContaining('_Answered comments through 2026-01-05T00:00:00Z_'));
    });

    it('a mid-run operator comment (between the ask snapshot and the deliverable post) still reads as unanswered', () => {
      const card = pmCard({
        comments: [
          opComment('please check the trigger', '2026-01-01T00:00:00Z'), // T1 — the original ask, snapshotted
          { body: '**PM — request handled (research) ✅**\n\nDone.\n\n_Answered comments through 2026-01-01T00:00:00Z_', createdAt: '2026-01-01T00:10:00Z', userName: null }, // T3 — posted minutes later, but the marker records T1
          opComment('actually also check the LinkedIn profile', '2026-01-01T00:05:00Z'), // T2 — mid-run, between T1 and T3
        ],
      });
      expect(pmReviewQueueStats([card])).toEqual({ total: 1, unanswered: 1 });
    });

    it('WITHOUT the marker, the same mid-run comment would be silently missed (documents the failure mode the fix closes)', () => {
      const card = pmCard({
        comments: [
          opComment('please check the trigger', '2026-01-01T00:00:00Z'), // T1
          agentComment('request handled (research) ✅', '2026-01-01T00:10:00Z'), // T3, no marker — raw createdAt used
          opComment('actually also check the LinkedIn profile', '2026-01-01T00:05:00Z'), // T2, between T1 and T3
        ],
      });
      expect(pmReviewQueueStats([card])).toEqual({ total: 1, unanswered: 0 });
    });
  });

  // A revise_drafts step planned off ONE PM Review card's comment must not fan out and rewrite/demote OTHER
  // already-approved leads' drafts board-wide (the global reviseExistingDrafts).
  describe('revise_drafts scoping', () => {
    it('the PM Review ask branch scopes revise_drafts to the resolved contact — never the board-wide fetch', async () => {
      mListActiveDrafts.mockClear();
      nextPlan = { understanding: 'fix the em-dashes', steps: [{ role: 'revise_drafts', task: 'fix em-dashes' }] };
      mGetContact.mockResolvedValue({ id: 'c1', apolloContactId: null, name: 'Sam', status: 'qualified', workEmail: null, emailBouncedAt: null });
      mContactDrafts.mockResolvedValue([{ id: 'd1', contactId: 'c1', apolloContactId: null, contactName: 'Sam', company: 'Acme', ticketId: 'pm_1', channel: 'email', variantId: 'v1', subject: 'Hi', body: 'draft body', reviewStatus: 'pending' }]);
      mRunAgent.mockReset().mockImplementation(async (a: any) => (a?.agent === 'pm' ? nextPlan : a?.agent === 'drafter' ? { revisions: [{ ref: '1', newBody: 'fixed body' }], summary: 'fixed' } : a?.agent === 'qa' ? qaPassAll(a) : { result: 'ok', sources: [] }));
      mListPmReview.mockResolvedValue([pmCard({ comments: [opComment('fix the em-dashes', '2026-01-01T00:00:00Z')] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mContactDrafts).toHaveBeenCalledWith('c1');
      expect(mUpdateDraft).toHaveBeenCalledWith('d1', expect.objectContaining({ body: 'fixed body' }));
      expect(mListActiveDrafts).not.toHaveBeenCalled(); // never the board-wide fetch
      expect(res.pmReview.processed[0]).toMatchObject({ kind: 'ask' });
    });

    it('the label lane keeps the board-wide reviseExistingDrafts (unscoped — the `request` label is the deliberate trigger)', async () => {
      mListActiveDrafts.mockClear();
      nextPlan = { understanding: 'fix formatting', steps: [{ role: 'revise_drafts', task: 'fix formatting' }] };
      mRunAgent.mockReset().mockImplementation(async (a: any) => (a?.agent === 'pm' ? nextPlan : a?.agent === 'drafter' ? { revisions: [], summary: 'nothing to change' } : { result: 'ok', sources: [] }));
      mList.mockResolvedValue([reqIn('Backlog')]);
      await processRequests(config());
      expect(mListActiveDrafts).toHaveBeenCalled();
    });
  });

  // listIssuesInState pages comments at 30; Linear returns comments oldest-first, so a card with ≥30
  // comments may be missing its true newest ones — every recency decision above would then act on a stale
  // view. Defer instead (deferral is free — the latches make it costless).
  describe('comment-window truncation guard', () => {
    it('a card carrying the full 30-comment page is skipped this pass (possible truncation)', async () => {
      const manyComments = Array.from({ length: 30 }, (_, i) => opComment(`c${i}`, `2026-01-01T00:${String(i).padStart(2, '0')}:00Z`));
      mListPmReview.mockResolvedValue([pmCard({ comments: manyComments })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).not.toHaveBeenCalled();
      expect(res.pmReview.processed).toHaveLength(0);
      expect(res.gaps.some((g) => /may be truncated/.test(g))).toBe(true);
    });

    it('a full page still counts when the operator allowlist filtered most of it away', async () => {
      // The Coordinator keeps the raw page size in fetchedCommentCount when it drops unlisted authors.
      mListPmReview.mockResolvedValue([{ ...pmCard({ comments: [opComment('please check', '2026-01-01T00:00:00Z')] }), fetchedCommentCount: 30 }]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(mPostWork).not.toHaveBeenCalled();
      expect(res.gaps.some((g) => /may be truncated \(30 of/.test(g))).toBe(true);
    });

    it('a card with fewer than 30 comments is unaffected', async () => {
      mListPmReview.mockResolvedValue([pmCard({ comments: [opComment('please check', '2026-01-01T00:00:00Z')] })]);
      const res = await processRequests({ ...config(), pmReviewQueueEnabled: true });
      expect(res.gaps.some((g) => /may be truncated/.test(g))).toBe(false);
    });
  });
});

// pmReviewQueueStats — the read-only definition the morning-brief line shares with processPmReviewQueue's
// own explicit-ask condition (gesture-excluded), so the two can never silently disagree.
describe('pmReviewQueueStats — unit', () => {
  it('counts total cards and how many carry an unanswered (non-gesture) operator ask', () => {
    const cards: LabeledIssue[] = [
      pmCard({ id: 'a', comments: [opComment('please check', '2026-01-01T00:00:00Z')] }), // unanswered
      pmCard({ id: 'b', comments: [opComment('please check', '2026-01-01T00:00:00Z'), agentComment('done', '2026-01-02T00:00:00Z')] }), // answered
      pmCard({ id: 'c', comments: [opComment('approve', '2026-01-01T00:00:00Z')] }), // a gesture, not an ask
      pmCard({ id: 'd', comments: [] }), // no comments at all
    ];
    expect(pmReviewQueueStats(cards)).toEqual({ total: 4, unanswered: 1 });
  });

  it('empty list → {total:0, unanswered:0}', () => {
    expect(pmReviewQueueStats([])).toEqual({ total: 0, unanswered: 0 });
  });
});

// The request lane's revise_drafts gets the same profile inputs as the nightly redraft, and QA re-checks
// every edit before it replaces the stored draft. An edit QA does not pass is never written.
describe('revise_drafts — profile inputs and the QA gate', () => {
  const reviseReq = () => {
    nextPlan = { understanding: 'tighten the subject lines', steps: [{ role: 'revise_drafts', task: 'tighten the subject lines' }] };
    mList.mockResolvedValue([reqIn('Backlog')]);
  };
  const wire = (qaVerdict: (a: any) => unknown, revisions: unknown[] = [{ ref: '1', newSubject: 'Denver', newBody: 'revised body' }]) =>
    mRunAgent.mockReset().mockImplementation(async (a: any) =>
      a?.agent === 'pm' ? nextPlan : a?.agent === 'drafter' ? { revisions, summary: 'tightened' } : a?.agent === 'qa' ? qaVerdict(a) : { result: 'ok', sources: [] },
    );
  const inputOf = (agent: string) => JSON.parse(mRunAgent.mock.calls.find((c) => (c[0] as any).agent === agent)![0].input);

  beforeEach(() => {
    mListActiveDrafts.mockReset().mockResolvedValue([activeDraft()]);
    mUpdateDraft.mockReset().mockResolvedValue(undefined);
    mPriorTouches.mockReset().mockResolvedValue([]);
  });

  it('the Drafter gets the company, voice and audiences docs and the sign-off name', async () => {
    reviseReq();
    wire(qaPassAll);
    await processRequests({ ...config(), operatorName: 'Avery Lane' });
    const input = inputOf('drafter');
    expect(input.companyDoc.length).toBeGreaterThan(0);
    expect(input.voiceDoc.length).toBeGreaterThan(0);
    expect(typeof input.audiencesDoc).toBe('string');
    expect(input.signOffName).toBe('Avery Lane');
    expect(input.drafts[0]).toMatchObject({ ref: '1', prospectSources: activeDraft().prospectSources, lead: { sources: activeDraft().contactSources } });
  });

  it('QA sees the revised text with the lead\'s SDR sources, and a pass is written with its QA status and citations', async () => {
    reviseReq();
    wire(qaPassAll);
    await processRequests(config());
    const qaInput = inputOf('qa');
    expect(qaInput.packages[0].drafts[0]).toMatchObject({ apolloContactId: 'a1', subject: 'Denver', body: 'revised body', variantId: 'v1' });
    expect(qaInput.prospectContext[0]).toMatchObject({ apolloContactId: 'a1', sources: activeDraft().contactSources });
    expect(qaInput.companyDoc.length).toBeGreaterThan(0);
    expect(mUpdateDraft).toHaveBeenCalledWith('d1', expect.objectContaining({ subject: 'Denver', body: 'revised body', qaPassed: true, prospectSources: activeDraft().prospectSources }));
    expect(mPostWork).toHaveBeenCalledWith('iss_lead', expect.stringContaining('revised'), expect.stringContaining('re-checked by QA'));
  });

  it('a QA revision request leaves the stored draft alone and posts the reason on its ticket', async () => {
    reviseReq();
    wire((a) => {
      const { packages } = JSON.parse(a.input);
      return { passed: [], flagged: [], revisionRequests: [{ draft: packages[0].drafts[0], reason: 'cites a figure not in the company doc' }], summary: 'one issue' };
    });
    const res = await processRequests(config());
    expect(mUpdateDraft).not.toHaveBeenCalled();
    expect(mPostWork).toHaveBeenCalledWith('iss_lead', expect.stringContaining('not applied'), expect.stringContaining('cites a figure not in the company doc'));
    const deliverable = mPostWork.mock.calls.find((c: unknown[]) => c[0] === 'iss_Backlog' && String(c[1]).includes('request handled'));
    expect(String(deliverable?.[2])).toContain('QA held 1 revision');
    expect(res.processed).toHaveLength(1);
  });

  it('a draft QA returns no verdict for is not written either', async () => {
    reviseReq();
    wire(() => ({ passed: [], flagged: [], revisionRequests: [], summary: 'nothing' }));
    await processRequests(config());
    expect(mUpdateDraft).not.toHaveBeenCalled();
    expect(mPostWork).toHaveBeenCalledWith('iss_lead', expect.stringContaining('not applied'), expect.stringContaining('no verdict'));
  });

  it('a QA failure writes nothing and leaves `request` for a retry', async () => {
    reviseReq();
    mRunAgent.mockReset().mockImplementation(async (a: any) => {
      if (a?.agent === 'pm') return nextPlan;
      if (a?.agent === 'drafter') return { revisions: [{ ref: '1', newBody: 'revised body' }], summary: 'x' };
      if (a?.agent === 'qa') throw new Error('model overloaded');
      return { result: 'ok', sources: [] };
    });
    const res = await processRequests(config());
    expect(mUpdateDraft).not.toHaveBeenCalled();
    expect(res.gaps.some((g) => /step 'revise_drafts' failed: model overloaded/.test(g))).toBe(true);
    expect(mSetLabels).not.toHaveBeenCalled();
  });

  it('a follow-up touch is checked against the thread before it', async () => {
    reviseReq();
    mListActiveDrafts.mockResolvedValue([activeDraft({ isFollowup: true, touchNumber: 2 })]);
    mPriorTouches.mockResolvedValue([{ touchNumber: 1, channel: 'email', hookId: 'new-leader', subject: 'Hi', body: 'touch one' }]);
    wire(qaPassAll);
    await processRequests(config());
    expect(mPriorTouches).toHaveBeenCalledWith('c1', 2);
    expect(inputOf('qa').prospectContext[0].priorTouches).toHaveLength(1);
  });
});

describe('qaBatches — no two drafts in one QA pass share a draftKey', () => {
  const d = (variantId: string, isFollowup: boolean, touchNumber: number) =>
    ({ draft: { apolloContactId: 'a1', channel: 'email' as const, hookId: 'h', variantId, isFollowup, touchNumber, body: 'b', proofClaimsUsed: [] } });
  it('splits Touch-2 and Touch-3 of one contact, keeps distinct drafts together', () => {
    const batches = qaBatches([d('v1', false, 1), d('v1', true, 2), d('v1', true, 3), d('v2', false, 1)]);
    expect(batches.map((b) => b.map((c) => c.draft.touchNumber))).toEqual([[1, 2, 1], [3]]);
  });
});
