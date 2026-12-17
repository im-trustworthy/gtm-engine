// Board routing tests: held/failed cards must leave the WIP columns with a
// reason label + a move to a terminal bucket, and stale WIP must be swept. Covers the pure routing logic
// plus holdTicket/sweepStaleWip mechanics with the Linear integration mocked.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const linearMocks = vi.hoisted(() => ({
  ensureWorkflowStates: vi.fn(),
  ensureLabels: vi.fn(),
  listIssuesInStates: vi.fn(),
  getIssueLabelIds: vi.fn(),
  getIssueState: vi.fn(),
  transitionTicket: vi.fn(),
  setIssueLabels: vi.fn(),
  addComment: vi.fn(),
  createTicket: vi.fn(),
  setIssuePriority: vi.fn(),
  findIssueByTitle: vi.fn(),
  updateIssueBody: vi.fn(),
  updateIssueTitle: vi.fn(),
  getIssueComments: vi.fn(),
  listTeamIssuesWithSignals: vi.fn(),
  listLabeledIssues: vi.fn(),
  listIssuesInState: vi.fn(),
  getIssueAttribution: vi.fn(),
  getViewer: vi.fn(),
}));
vi.mock('../integrations/linear', () => linearMocks);

import { Coordinator, classifyQaHold, HOLD_ROUTING, WORKFLOW_STATES, DECIDABLE_STATES, DISPOSITION_LABELS, CHANNEL_LABELS, type HoldCategory } from './coordinator';
import { loadConfig } from '../config';

describe('board scaffolding', () => {
  it('WORKFLOW_STATES adds In Sequence (started) + Replied (completed, the win terminal)', () => {
    const byName = Object.fromEntries(WORKFLOW_STATES.map((s) => [s.name, s.type]));
    expect(byName['In Sequence']).toBe('started');
    expect(byName['Replied']).toBe('completed'); // a win, NOT the canceled Held bucket
  });
  it('DECIDABLE_STATES includes In Sequence so manual holds on a live sequence are scanned (not dropped)', () => {
    expect(DECIDABLE_STATES).toContain('In Sequence');
  });
  it('WORKFLOW_STATES adds the Timeout column (started snooze parking-lot)', () => {
    const byName = Object.fromEntries(WORKFLOW_STATES.map((s) => [s.name, s.type]));
    expect(byName['Timeout']).toBe('started');
  });
  it('DECIDABLE_STATES includes Timeout so a disp-* gesture inside the parking lot is still read', () => {
    expect(DECIDABLE_STATES).toContain('Timeout');
  });
  it('DISPOSITION_LABELS declares needs-disposition + timeout + the 3 disp-* gesture labels', () => {
    const names = DISPOSITION_LABELS.map((l) => l.name);
    expect(names).toEqual(expect.arrayContaining(['needs-disposition', 'timeout', 'disp-close', 'disp-timeout', 'disp-multithread']));
  });
});

describe('classifyQaHold — derive the board bucket from QA flags', () => {
  it('only TRUE fabrication → hallucination (Trash)', () => {
    expect(classifyQaHold([{ reason: 'fabricated the 45% pipeline-lift figure' }])).toBe('hallucination');
    expect(classifyQaHold([{ reason: 'a made-up customer logo' }])).toBe('hallucination');
  });
  it('uncited / not-traceable / overreaching claims → unsupported-claim (Canceled, recoverable)', () => {
    expect(classifyQaHold([{ reason: 'the no-restrictions claim is unsupported by the capabilities doc' }])).toBe('unsupported-claim');
    // doc-traceability failure must NOT be treated as fabrication → recoverable, not Trash
    expect(classifyQaHold([{ reason: 'cites a stat not in the capabilities doc', guardrail: 'verified-facts' }])).toBe('unsupported-claim');
    expect(classifyQaHold([{ reason: 'claim has no source; untraceable' }])).toBe('unsupported-claim');
    // the code-enforced source check (qa.ts enforceSourceVerification) is recoverable, not fabrication
    expect(classifyQaHold([{ reason: 'Unverified source: https://northwind.example/funding was not fetched to confirm "raised a round"', guardrail: 'unverified-source' }])).toBe('unsupported-claim');
  });
  it('outdated triggers → stale-trigger', () => {
    expect(classifyQaHold([{ reason: 'the event already concluded last month', guardrail: 'no-stale-trigger' }])).toBe('stale-trigger');
  });
  it('lapsed / expired / final-term standing relationships → stale-trigger (signal-currency holds route correctly)', () => {
    expect(classifyQaHold([{ reason: 'the Kestrel Pay partnership is in its final term, not renewed' }])).toBe('stale-trigger');
    expect(classifyQaHold([{ reason: 'this partnership has lapsed / is no longer active' }])).toBe('stale-trigger');
    expect(classifyQaHold([{ reason: 'cited deal expired; non-renewed' }])).toBe('stale-trigger');
    // verb forms the signal-currency prompts emit must route to stale-trigger, not qa-fail
    expect(classifyQaHold([{ reason: 'the contract is expiring this summer' }])).toBe('stale-trigger');
    expect(classifyQaHold([{ reason: 'the relationship is lapsing and no longer forward-active' }])).toBe('stale-trigger');
    expect(classifyQaHold([{ reason: 'failed the signal currency check' }])).toBe('stale-trigger');
  });
  it('anything else → qa-fail', () => {
    expect(classifyQaHold([{ reason: 'subject line too long; tone is off' }])).toBe('qa-fail');
  });
  it('true fabrication wins even amid other flags', () => {
    expect(classifyQaHold([{ reason: 'tone is off' }, { reason: 'fabricated a quote' }])).toBe('hallucination');
  });
  // A draft still failing after its revision round(s) carries the prefix "Still failing QA after N
  // revision(s) — <ORIGINAL reason>". The prefix itself matches none of the category regexes, so the bucket
  // still derives from the original reason — pinned here so a prefix rewording can't silently break routing.
  it('the "Still failing QA after …" prefix does not disturb the category (original reason intact)', () => {
    expect(classifyQaHold([{ reason: 'Still failing QA after one revision — the event already concluded last month' }])).toBe('stale-trigger');
    expect(classifyQaHold([{ reason: 'Still failing QA after 2 revisions — fabricated the 45% pipeline-lift figure' }])).toBe('hallucination');
  });
});

describe('HOLD_ROUTING — Trash vs Canceled', () => {
  it('unsalvageable categories route to Trash', () => {
    expect(HOLD_ROUTING['no-draft'].state).toBe('Trash');
    expect(HOLD_ROUTING.hallucination.state).toBe('Trash');
  });
  it('valid-but-rejected categories route to Canceled', () => {
    for (const c of ['unsupported-claim', 'stale-trigger', 'qa-fail', 'pm-hold'] as HoldCategory[]) {
      expect(HOLD_ROUTING[c].state).toBe('Canceled');
    }
  });
  it('each category has a distinct reason label', () => {
    const labels = Object.values(HOLD_ROUTING).map((r) => r.label);
    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe('Coordinator — terminal routing (Linear mocked)', () => {
  function makeCoordinator(): Coordinator {
    return new Coordinator({ ...loadConfig(), linearTeamId: 'team_test' });
  }

  beforeEach(() => {
    process.env.LINEAR_API_KEY = 'test-key';
    for (const fn of Object.values(linearMocks)) fn.mockReset();
    linearMocks.ensureWorkflowStates.mockResolvedValue({
      Trash: 'st_trash', Canceled: 'st_cancel', Qualified: 'st_q', Drafting: 'st_d', QA: 'st_qa', 'PM Review': 'st_pm', 'Ready for Review': 'st_ready',
      'In Sequence': 'st_seq', Replied: 'st_replied',
    });
    linearMocks.ensureLabels.mockResolvedValue({
      'no-draft': 'lb_nodraft', hallucination: 'lb_halluc', 'unsupported-claim': 'lb_unsup', 'stale-trigger': 'lb_stale', 'qa-fail': 'lb_qa', 'pm-hold': 'lb_pm',
      'follow-up-due': 'lb_fud', 'sequence-done': 'lb_done', 'awaiting-send': 'lb_await', 'needs-disposition': 'lb_needsdisp',
      'disp-close': 'lb_dispclose', 'disp-timeout': 'lb_disptimeout', 'disp-multithread': 'lb_dispmulti',
    });
    linearMocks.setIssuePriority.mockResolvedValue(undefined);
    linearMocks.transitionTicket.mockResolvedValue(undefined);
    linearMocks.setIssueLabels.mockResolvedValue(undefined);
    linearMocks.addComment.mockResolvedValue(undefined);
  });
  afterEach(() => {
    delete process.env.LINEAR_API_KEY;
  });

  it('init ensures the `linkedin-sent` declaration label (insert-once ignition depends on it existing)', async () => {
    const coord = makeCoordinator();
    await coord.init();
    const ensured = linearMocks.ensureLabels.mock.calls[0]![1] as Array<{ name: string }>;
    expect(ensured.some((l) => l.name === 'linkedin-sent')).toBe(true);
  });

  it('holdTicket moves a no-draft card to Trash with the no-draft label + a comment', async () => {
    const coord = makeCoordinator();
    await coord.init();
    await coord.holdTicket('issue_1', 'no-draft', 'PM — HELD ⛔ (no draft)', 'Drafter produced no draft.');
    expect(linearMocks.addComment).toHaveBeenCalledWith('issue_1', expect.stringContaining('no draft'));
    expect(linearMocks.setIssueLabels).toHaveBeenCalledWith('issue_1', ['lb_nodraft']);
    expect(linearMocks.transitionTicket).toHaveBeenCalledWith('issue_1', 'st_trash');
  });

  it('holdTicket routes a pm-hold to Canceled', async () => {
    const coord = makeCoordinator();
    await coord.init();
    await coord.holdTicket('issue_2', 'pm-hold', 'PM — HELD ⛔', 'overreaching claim');
    expect(linearMocks.transitionTicket).toHaveBeenCalledWith('issue_2', 'st_cancel');
    expect(linearMocks.setIssueLabels).toHaveBeenCalledWith('issue_2', ['lb_pm']);
  });

  it('sweepStaleWip moves only cards older than the threshold to Canceled + stale-trigger', async () => {
    linearMocks.listIssuesInStates.mockResolvedValue([
      { id: 'old', title: 'old', stateName: 'Qualified', updatedAt: '2026-06-20T00:00:00.000Z' },
      { id: 'fresh', title: 'fresh', stateName: 'QA', updatedAt: '2026-06-24T06:00:00.000Z' },
    ]);
    const coord = makeCoordinator();
    await coord.init();
    const swept = await coord.sweepStaleWip('2026-06-22T00:00:00.000Z');
    expect(swept).toBe(1);
    expect(linearMocks.transitionTicket).toHaveBeenCalledWith('old', 'st_cancel');
    expect(linearMocks.setIssueLabels).toHaveBeenCalledWith('old', ['lb_stale']);
    expect(linearMocks.transitionTicket).not.toHaveBeenCalledWith('fresh', expect.anything());
  });

  it('sweepStaleWip with a review cutoff also ages out a stale Ready for Review backlog (never PM Review)', async () => {
    linearMocks.listIssuesInStates
      .mockResolvedValueOnce([{ id: 'wip-old', title: 'x', stateName: 'QA', updatedAt: '2026-06-20T00:00:00.000Z' }]) // WIP group
      .mockResolvedValueOnce([ // Ready for Review group
        { id: 'rfr-old', title: 'y', stateName: 'Ready for Review', updatedAt: '2026-06-18T00:00:00.000Z' },
        { id: 'rfr-fresh', title: 'z', stateName: 'Ready for Review', updatedAt: '2026-06-25T00:00:00.000Z' },
      ]);
    const coord = makeCoordinator();
    await coord.init();
    const swept = await coord.sweepStaleWip('2026-06-26T00:00:00.000Z', '2026-06-21T00:00:00.000Z');
    expect(swept).toBe(2); // wip-old (<06-26) + rfr-old (<06-21); rfr-fresh is kept
    expect(linearMocks.transitionTicket).toHaveBeenCalledWith('wip-old', 'st_cancel');
    expect(linearMocks.transitionTicket).toHaveBeenCalledWith('rfr-old', 'st_cancel');
    expect(linearMocks.transitionTicket).not.toHaveBeenCalledWith('rfr-fresh', expect.anything());
    const queriedStates = linearMocks.listIssuesInStates.mock.calls.flatMap((c: any) => c[1]);
    expect(queriedStates).toContain('Ready for Review');
    expect(queriedStates).not.toContain('PM Review'); // PM Review is NEVER auto-swept (gesture-safety)
  });

  it('sweepStaleWip queries ONLY the WIP group when no review cutoff is passed (backward compat)', async () => {
    linearMocks.listIssuesInStates.mockResolvedValue([{ id: 'wip-old', title: 'x', stateName: 'Qualified', updatedAt: '2026-06-20T00:00:00.000Z' }]);
    const coord = makeCoordinator();
    await coord.init();
    const swept = await coord.sweepStaleWip('2026-06-22T00:00:00.000Z'); // one arg — the original nightly call shape
    expect(swept).toBe(1);
    expect(linearMocks.listIssuesInStates).toHaveBeenCalledTimes(1);
  });

  it('holdTicket is a safe no-op when Linear is not configured', async () => {
    delete process.env.LINEAR_API_KEY;
    const coord = makeCoordinator();
    await expect(coord.holdTicket('x', 'no-draft', 'h', 'b')).resolves.toBeUndefined();
    await expect(coord.sweepStaleWip('2026-06-22T00:00:00.000Z')).resolves.toBe(0);
    expect(linearMocks.transitionTicket).not.toHaveBeenCalled();
  });

  it('sweepAwaitingSend bumps Urgent + adds awaiting-send to each stalled card, skipping null issueId', async () => {
    linearMocks.getIssueLabelIds.mockResolvedValue([]); // no existing labels → the label gets written
    const coord = makeCoordinator();
    await coord.init();
    const surfaced = await coord.sweepAwaitingSend([{ linearIssueId: 'iss_a' }, { linearIssueId: null }, { linearIssueId: 'iss_b' }]);
    expect(surfaced).toBe(2); // the null-ticket stall is skipped (not counted)
    expect(linearMocks.setIssuePriority).toHaveBeenCalledWith('iss_a', 1); // Urgent — floats to top
    expect(linearMocks.setIssuePriority).toHaveBeenCalledWith('iss_b', 1);
    expect(linearMocks.setIssueLabels).toHaveBeenCalledWith('iss_a', ['lb_await']);
    expect(linearMocks.setIssueLabels).toHaveBeenCalledWith('iss_b', ['lb_await']);
  });

  it('sweepAwaitingSend is idempotent — a card already labeled awaiting-send is not re-written (priority still re-asserted)', async () => {
    linearMocks.getIssueLabelIds.mockResolvedValue([{ id: 'lb_await', name: 'awaiting-send' }]); // already present
    const coord = makeCoordinator();
    await coord.init();
    const surfaced = await coord.sweepAwaitingSend([{ linearIssueId: 'iss_a' }]);
    expect(surfaced).toBe(1);
    expect(linearMocks.setIssuePriority).toHaveBeenCalledWith('iss_a', 1);
    expect(linearMocks.setIssueLabels).not.toHaveBeenCalled(); // label present → no redundant write
  });

  it('sweepAwaitingSend is a safe no-op when Linear is not configured', async () => {
    delete process.env.LINEAR_API_KEY;
    const coord = makeCoordinator();
    await expect(coord.sweepAwaitingSend([{ linearIssueId: 'x' }])).resolves.toBe(0);
    expect(linearMocks.setIssuePriority).not.toHaveBeenCalled();
  });

  it('isIssueLive: true for a card in a live lifecycle state (not Trash/Canceled/Done)', async () => {
    linearMocks.getIssueState.mockResolvedValue('Qualified');
    const coord = makeCoordinator();
    await coord.init();
    expect(await coord.isIssueLive('issue_1')).toBe(true);
  });

  it('isIssueLive: false for a card sweepStaleWip/holdTicket already moved to Canceled/Trash/Done', async () => {
    linearMocks.getIssueState.mockResolvedValue('Canceled');
    const coord = makeCoordinator();
    await coord.init();
    expect(await coord.isIssueLive('issue_1')).toBe(false);
  });

  it('isIssueLive degrades to true (trust the DB signal) on a missing state, a read failure, or Linear not configured', async () => {
    linearMocks.getIssueState.mockResolvedValue(null);
    const coord = makeCoordinator();
    await coord.init();
    expect(await coord.isIssueLive('issue_missing')).toBe(true);

    linearMocks.getIssueState.mockRejectedValue(new Error('timeout'));
    expect(await coord.isIssueLive('issue_err')).toBe(true);

    delete process.env.LINEAR_API_KEY;
    const disabled = makeCoordinator();
    expect(await disabled.isIssueLive('issue_x')).toBe(true);
    expect(linearMocks.getIssueState).not.toHaveBeenCalledWith('issue_x');
  });

  it('surfaceDisposition posts the PM comment + Urgent + needs-disposition, dropping the stale follow-up flags', async () => {
    linearMocks.getIssueLabelIds.mockResolvedValue([]); // no existing labels → needs-disposition gets written
    const coord = makeCoordinator();
    await coord.init();
    const ok = await coord.surfaceDisposition('iss_1', 'PM — Sequence exhausted · 3/3 touches · no reply. Pick one:', 'body with the 3 options');
    expect(ok).toBe(true);
    expect(linearMocks.addComment).toHaveBeenCalledWith('iss_1', expect.stringContaining('**PM — Sequence exhausted')); // bold heading → trips AGENT_HEADING
    expect(linearMocks.setIssuePriority).toHaveBeenCalledWith('iss_1', 1); // Urgent — floats to the TOP
    expect(linearMocks.setIssueLabels).toHaveBeenCalledWith('iss_1', ['lb_needsdisp']);
  });

  it('surfaceDisposition is a safe no-op when Linear is not configured', async () => {
    delete process.env.LINEAR_API_KEY;
    const coord = makeCoordinator();
    await expect(coord.surfaceDisposition('iss_1', 'h', 'b')).resolves.toBe(false);
    expect(linearMocks.addComment).not.toHaveBeenCalled();
  });

  it('surfaceDisposition WIPES a stale disp-* label from a PRIOR cycle (a fresh cycle starts clean)', async () => {
    // The card re-exhausted (cycle 2) but still carries cycle 1's disp-close label; surfacing must strip it so it
    // can't replay as this cycle's answer. removeLabel reads the current set, so present it with the stale label.
    linearMocks.getIssueLabelIds.mockResolvedValue([{ id: 'lb_dispclose', name: 'disp-close' }]);
    const coord = makeCoordinator();
    await coord.init();
    await coord.surfaceDisposition('iss_1', 'PM — Sequence exhausted', 'the 3 options');
    // the stale disp-close label was removed — setIssueLabels was called with a set NOT containing it
    const removedDisp = linearMocks.setIssueLabels.mock.calls.some((c) => !(c[1] as string[]).includes('lb_dispclose'));
    expect(removedDisp).toBe(true);
  });

  it('transition records a gap (not a silent no-op) when the target state is missing from the board', async () => {
    linearMocks.ensureWorkflowStates.mockResolvedValue({ Trash: 'st_trash' }); // 'Canceled' absent
    const coord = makeCoordinator();
    await coord.init();
    await coord.holdTicket('issue_x', 'pm-hold', 'PM — HELD', 'held'); // pm-hold routes to Canceled
    expect(linearMocks.transitionTicket).not.toHaveBeenCalled();
    expect(coord.gaps.some((g) => g.message.includes("no workflow state named 'Canceled'"))).toBe(true);
  });

  it('clearHoldLabels strips only the hold labels, preserving others', async () => {
    linearMocks.getIssueLabelIds.mockResolvedValue([
      { id: 'lb_halluc', name: 'hallucination' },
      { id: 'lb_staged', name: 'staged' },
    ]);
    const coord = makeCoordinator();
    await coord.init();
    await coord.clearHoldLabels('issue_y');
    expect(linearMocks.setIssueLabels).toHaveBeenCalledWith('issue_y', ['lb_staged']);
  });

  // GTM_PM_REVIEW_QUEUE — the 'PM Review' column worked as a queue (orchestrator/requests.ts
  // processPmReviewQueue). Selection is by STATE (listIssuesInState), distinct from listRequests's
  // `request`-label selection (listLabeledIssues).
  describe('listPmReviewCards', () => {
    it('queries listIssuesInState for the PM Review state and returns its issues', async () => {
      const issues = [{ id: 'i1', identifier: 'GTM-1', title: 't', body: '', stateName: 'PM Review', priority: 2, labels: [], comments: [], updatedAt: '2026-01-01T00:00:00Z' }];
      linearMocks.listIssuesInState.mockResolvedValue(issues);
      const coord = makeCoordinator();
      await coord.init();
      const out = await coord.listPmReviewCards();
      expect(linearMocks.listIssuesInState).toHaveBeenCalledWith('team_test', 'PM Review');
      expect(out).toEqual(issues);
    });

    it('a listIssuesInState failure returns [] and records a gap (never throws)', async () => {
      linearMocks.listIssuesInState.mockRejectedValue(new Error('linear down'));
      const coord = makeCoordinator();
      await coord.init();
      const out = await coord.listPmReviewCards();
      expect(out).toEqual([]);
      expect(coord.gaps.some((g) => g.message.includes('listPmReviewCards failed'))).toBe(true);
    });

    it('Linear not configured (disabled coordinator) → [] and NO Linear read at all', async () => {
      delete process.env.LINEAR_API_KEY; // disables the coordinator regardless of the outer beforeEach
      const coord = makeCoordinator();
      const out = await coord.listPmReviewCards();
      expect(out).toEqual([]);
      expect(linearMocks.listIssuesInState).not.toHaveBeenCalled();
      process.env.LINEAR_API_KEY = 'test-key'; // restore for any afterEach expectations
    });
  });
});

// Board-flow primitives: the priority sort lever + single-label add/remove that compose with
// the card's existing labels (the scheduler bumps Urgent + follow-up-due; intake/scheduler clear it).
describe('Coordinator — board primitives (setPriority / addLabel / removeLabel)', () => {
  function makeCoordinator(): Coordinator {
    return new Coordinator({ ...loadConfig(), linearTeamId: 'team_test' });
  }
  beforeEach(() => {
    process.env.LINEAR_API_KEY = 'test-key';
    for (const fn of Object.values(linearMocks)) fn.mockReset();
    linearMocks.ensureWorkflowStates.mockResolvedValue({ 'In Sequence': 'st_seq', Replied: 'st_replied' });
    linearMocks.ensureLabels.mockResolvedValue({ 'follow-up-due': 'lb_fud', 'sequence-done': 'lb_done', staged: 'lb_staged', 'follow-up-held': 'lb_held' });
    linearMocks.setIssuePriority.mockResolvedValue(undefined);
    linearMocks.setIssueLabels.mockResolvedValue(undefined);
    linearMocks.addComment.mockResolvedValue(undefined);
  });
  afterEach(() => {
    delete process.env.LINEAR_API_KEY;
  });

  it('setPriority writes the Linear priority (the sort lever)', async () => {
    const coord = makeCoordinator();
    await coord.init();
    await coord.setPriority('iss_1', 1); // Urgent
    expect(linearMocks.setIssuePriority).toHaveBeenCalledWith('iss_1', 1);
  });

  it('addLabel unions the label into the existing set (preserves staged)', async () => {
    linearMocks.getIssueLabelIds.mockResolvedValue([{ id: 'lb_staged', name: 'staged' }]);
    const coord = makeCoordinator();
    await coord.init();
    await coord.addLabel('iss_1', 'follow-up-due');
    expect(linearMocks.setIssueLabels).toHaveBeenCalledWith('iss_1', ['lb_staged', 'lb_fud']);
  });

  it('addLabel is a no-op when the label is already present (no write)', async () => {
    linearMocks.getIssueLabelIds.mockResolvedValue([{ id: 'lb_fud', name: 'follow-up-due' }]);
    const coord = makeCoordinator();
    await coord.init();
    expect(await coord.addLabel('iss_1', 'follow-up-due')).toBe(true);
    expect(linearMocks.setIssueLabels).not.toHaveBeenCalled();
  });

  it('addLabel resolves a CHANNEL name (linkedin) to its ensured label id', async () => {
    linearMocks.ensureLabels.mockResolvedValue({ linkedin: 'lb_li' });
    linearMocks.getIssueLabelIds.mockResolvedValue([]);
    const coord = makeCoordinator();
    await coord.init();
    await coord.addLabel('iss_1', 'linkedin');
    expect(linearMocks.setIssueLabels).toHaveBeenCalledWith('iss_1', ['lb_li']);
  });

  it('init ENSURES the channel labels (email/linkedin/x) — else addLabel(channel) would silently no-op', async () => {
    const coord = makeCoordinator();
    await coord.init();
    const ensuredNames = (linearMocks.ensureLabels.mock.calls[0]![1] as Array<{ name: string }>).map((l) => l.name);
    expect(ensuredNames).toEqual(expect.arrayContaining(['email', 'linkedin', 'x']));
    expect(CHANNEL_LABELS.map((l) => l.name)).toEqual(['email', 'linkedin', 'x']); // names match the Channel union
  });

  it('removeLabel filters the label out, preserving the rest', async () => {
    linearMocks.getIssueLabelIds.mockResolvedValue([
      { id: 'lb_staged', name: 'staged' },
      { id: 'lb_fud', name: 'follow-up-due' },
    ]);
    const coord = makeCoordinator();
    await coord.init();
    await coord.removeLabel('iss_1', 'follow-up-due');
    expect(linearMocks.setIssueLabels).toHaveBeenCalledWith('iss_1', ['lb_staged']);
  });

  it('removeLabel is a no-op when the label is absent (no write)', async () => {
    linearMocks.getIssueLabelIds.mockResolvedValue([{ id: 'lb_staged', name: 'staged' }]);
    const coord = makeCoordinator();
    await coord.init();
    expect(await coord.removeLabel('iss_1', 'follow-up-due')).toBe(true);
    expect(linearMocks.setIssueLabels).not.toHaveBeenCalled();
  });

  // Hold-visibility latch (the idempotency crux): surfaceHold adds `follow-up-held` and posts ONE comment ONLY
  // when the label was freshly added; if it's already on the issue, no comment (a chronic hold can't re-post).
  it('surfaceHold: on a card WITHOUT the label, adds follow-up-held + posts ONE comment carrying the reason', async () => {
    linearMocks.getIssueLabelIds.mockResolvedValue([{ id: 'lb_staged', name: 'staged' }]); // not held yet
    const coord = makeCoordinator();
    await coord.init();
    const posted = await coord.surfaceHold('iss_1', 'QA flagged after one revision');
    expect(posted).toBe(true);
    expect(linearMocks.setIssueLabels).toHaveBeenCalledWith('iss_1', ['lb_staged', 'lb_held']); // label unioned in
    expect(linearMocks.addComment).toHaveBeenCalledTimes(1);
    const body = linearMocks.addComment.mock.calls[0]![1] as string;
    expect(body).toContain('QA flagged after one revision'); // the reason string
    expect(body).toContain('retries next run'); // the required latch language
  });

  it('surfaceHold: idempotent — a card that ALREADY has follow-up-held gets NO new comment and NO label write', async () => {
    linearMocks.getIssueLabelIds.mockResolvedValue([{ id: 'lb_held', name: 'follow-up-held' }]); // already latched
    const coord = makeCoordinator();
    await coord.init();
    const posted = await coord.surfaceHold('iss_1', 'QA flagged again this run');
    expect(posted).toBe(false); // the latch held — no re-post
    expect(linearMocks.setIssueLabels).not.toHaveBeenCalled();
    expect(linearMocks.addComment).not.toHaveBeenCalled();
  });

  it('surfaceHold: a Linear failure is swallowed into a gap (never throws) and posts no comment', async () => {
    linearMocks.getIssueLabelIds.mockRejectedValue(new Error('linear 500'));
    const coord = makeCoordinator();
    await coord.init();
    const posted = await coord.surfaceHold('iss_1', 'draft gen failed');
    expect(posted).toBe(false);
    expect(linearMocks.addComment).not.toHaveBeenCalled();
    expect(coord.gaps.some((g) => /surfaceHold failed/.test(g.message))).toBe(true);
  });

  it('clearHold removes follow-up-held (mirrors the awaiting-send/follow-up-due clears)', async () => {
    linearMocks.getIssueLabelIds.mockResolvedValue([
      { id: 'lb_staged', name: 'staged' },
      { id: 'lb_held', name: 'follow-up-held' },
    ]);
    const coord = makeCoordinator();
    await coord.init();
    await coord.clearHold('iss_1');
    expect(linearMocks.setIssueLabels).toHaveBeenCalledWith('iss_1', ['lb_staged']); // held filtered out, rest kept
  });

  it('these are no-ops when Linear is not configured', async () => {
    delete process.env.LINEAR_API_KEY;
    const coord = makeCoordinator();
    await coord.init();
    await coord.setPriority('iss_1', 1);
    expect(await coord.addLabel('iss_1', 'follow-up-due')).toBe(false);
    expect(linearMocks.setIssuePriority).not.toHaveBeenCalled();
  });
});

// updateTicketTitle un-masks a ticket title; getComments reads an issue's comments (e.g. for a re-run guard).
// Both follow the degrade-to-no-op / gap-on-failure pattern.
describe('Coordinator — updateTicketTitle / getComments (reveal visibility)', () => {
  function makeCoordinator(): Coordinator {
    return new Coordinator({ ...loadConfig(), linearTeamId: 'team_test' });
  }
  beforeEach(() => {
    process.env.LINEAR_API_KEY = 'test-key';
    for (const fn of Object.values(linearMocks)) fn.mockReset();
    linearMocks.ensureWorkflowStates.mockResolvedValue({});
    linearMocks.ensureLabels.mockResolvedValue({});
  });
  afterEach(() => {
    delete process.env.LINEAR_API_KEY;
  });

  it('updateTicketTitle writes the new title and returns true', async () => {
    linearMocks.updateIssueTitle.mockResolvedValue(undefined);
    const coord = makeCoordinator();
    await coord.init();
    const ok = await coord.updateTicketTitle('iss_1', '[A] Northwind Labs — Jordan M.');
    expect(ok).toBe(true);
    expect(linearMocks.updateIssueTitle).toHaveBeenCalledWith('iss_1', '[A] Northwind Labs — Jordan M.');
  });

  it('updateTicketTitle is a safe no-op (returns false, no write) when Linear is not configured', async () => {
    delete process.env.LINEAR_API_KEY;
    const coord = makeCoordinator();
    await coord.init();
    const ok = await coord.updateTicketTitle('iss_1', 'anything');
    expect(ok).toBe(false);
    expect(linearMocks.updateIssueTitle).not.toHaveBeenCalled();
  });

  it('updateTicketTitle swallows a Linear failure into a gap, never throws', async () => {
    linearMocks.updateIssueTitle.mockRejectedValue(new Error('linear 500'));
    const coord = makeCoordinator();
    await coord.init();
    const ok = await coord.updateTicketTitle('iss_1', 'anything');
    expect(ok).toBe(false);
    expect(coord.gaps.some((g) => /updateTicketTitle failed/.test(g.message))).toBe(true);
  });

  it('getComments returns the issue\'s comments', async () => {
    linearMocks.getIssueComments.mockResolvedValue([{ body: '**PM — emails revealed 📧**\n\n- Jordan — jordan@northwind.example', createdAt: '2026-08-12T00:00:00Z', userName: null }]);
    const coord = makeCoordinator();
    await coord.init();
    const comments = await coord.getComments('iss_1');
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain('emails revealed');
  });

  it('getComments degrades to [] when Linear is not configured', async () => {
    delete process.env.LINEAR_API_KEY;
    const coord = makeCoordinator();
    await coord.init();
    expect(await coord.getComments('iss_1')).toEqual([]);
    expect(linearMocks.getIssueComments).not.toHaveBeenCalled();
  });

  it('getComments degrades to [] + a gap on a read failure (never throws)', async () => {
    linearMocks.getIssueComments.mockRejectedValue(new Error('linear 500'));
    const coord = makeCoordinator();
    await coord.init();
    expect(await coord.getComments('iss_1')).toEqual([]);
    expect(coord.gaps.some((g) => /getComments failed/.test(g.message))).toBe(true);
  });
});

describe('Coordinator — Linear is configured only with a key and a team id', () => {
  const saved = process.env.LINEAR_API_KEY;
  afterEach(() => {
    if (saved === undefined) delete process.env.LINEAR_API_KEY;
    else process.env.LINEAR_API_KEY = saved;
  });

  it.each([
    ['a team id', 'team_test', true],
    ['a blank team id', '', false],
    ['a whitespace team id', '   ', false],
    ['the old placeholder', '<your-linear-team-uuid>', false],
  ])('with a key and %s', (_label, teamId, enabled) => {
    process.env.LINEAR_API_KEY = 'test-key';
    expect(new Coordinator({ ...loadConfig(), linearTeamId: teamId }).isEnabled).toBe(enabled);
  });
});

// GTM_OPERATOR_LINEAR_USERS: every comment list the engine reads goes through the Coordinator, so the
// allowlist is enforced here once. Agent-headed comments stay whoever posted them (the engine may write
// through an account that is not on the list); everything else must come from a listed operator.
describe('Coordinator — comments are scoped to the operator allowlist', () => {
  const OP_ID = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  const op = (body: string) => ({ body, createdAt: '2026-01-02T00:00:00Z', userName: 'Robin', userId: OP_ID, userEmail: null });
  const byEmail = (body: string) => ({ body, createdAt: '2026-01-02T00:00:00Z', userName: 'Sam', userId: 'other-id', userEmail: 'Sam@Brightwater.example' });
  const stranger = (body: string) => ({ body, createdAt: '2026-01-03T00:00:00Z', userName: 'Robin', userId: 'not-listed', userEmail: 'robin@elsewhere.example' });
  const agent = (body: string) => ({ body: `**PM** — ${body}`, createdAt: '2026-01-04T00:00:00Z', userName: 'Bot', userId: 'bot-id', userEmail: null });

  function makeCoordinator(operators: string[]): Coordinator {
    return new Coordinator({ ...loadConfig(), linearTeamId: 'team_test', operatorLinearUsers: operators });
  }
  beforeEach(() => {
    process.env.LINEAR_API_KEY = 'test-key';
    for (const fn of Object.values(linearMocks)) fn.mockReset();
    linearMocks.ensureWorkflowStates.mockResolvedValue({});
    linearMocks.ensureLabels.mockResolvedValue({});
  });
  afterEach(() => {
    delete process.env.LINEAR_API_KEY;
  });

  it('listSignals drops an unlisted author (even one using the operator display name) and keeps agent comments', async () => {
    linearMocks.listTeamIssuesWithSignals.mockResolvedValue([
      { id: 'i1', identifier: 'GTM-1', title: 't', stateName: 'Ready for Review', stateType: 'started', labels: [],
        comments: [op('hold'), stranger('approve'), agent('summary')] },
    ]);
    const coord = makeCoordinator([OP_ID]);
    await coord.init();
    const [issue] = await coord.listSignals();
    expect(issue!.comments.map((c) => c.body)).toEqual(['hold', '**PM** — summary']);
  });

  it('matches an allowlisted email case-insensitively', async () => {
    linearMocks.listTeamIssuesWithSignals.mockResolvedValue([
      { id: 'i1', identifier: 'GTM-1', title: 't', stateName: 'Ready for Review', stateType: 'started', labels: [],
        comments: [byEmail('approve'), stranger('hold')] },
    ]);
    const coord = makeCoordinator(['sam@brightwater.example']);
    await coord.init();
    const [issue] = await coord.listSignals();
    expect(issue!.comments.map((c) => c.body)).toEqual(['approve']);
  });

  it('with no allowlist every author counts, as before', async () => {
    linearMocks.listTeamIssuesWithSignals.mockResolvedValue([
      { id: 'i1', identifier: 'GTM-1', title: 't', stateName: 'Ready for Review', stateType: 'started', labels: [],
        comments: [op('hold'), stranger('approve')] },
    ]);
    const coord = makeCoordinator([]);
    await coord.init();
    const [issue] = await coord.listSignals();
    expect(issue!.comments).toHaveLength(2);
    expect('fetchedCommentCount' in issue!).toBe(false);
  });

  it('listPmReviewCards and listRequests filter too, and keep the raw page size for the truncation guard', async () => {
    const card = { id: 'i2', identifier: 'GTM-2', title: 't', body: '', stateName: 'PM Review', priority: 0, labels: [],
      comments: [stranger('please rewrite'), op('shorter subject')] };
    linearMocks.listIssuesInState.mockResolvedValue([card]);
    linearMocks.listLabeledIssues.mockResolvedValue([{ ...card, stateName: 'Backlog', labels: [{ id: 'lb_req', name: 'request' }] }]);
    linearMocks.getViewer.mockResolvedValue({ id: 'engine-id', email: null });
    linearMocks.getIssueAttribution.mockResolvedValue({
      creator: { id: OP_ID, email: null }, labels: [{ id: 'lb_req', name: 'request' }], history: [], complete: true,
    });
    const coord = makeCoordinator([OP_ID]);
    await coord.init();
    const [pm] = await coord.listPmReviewCards();
    expect(pm!.comments.map((c) => c.body)).toEqual(['shorter subject']);
    expect(pm!.fetchedCommentCount).toBe(2);
    const [req] = await coord.listRequests();
    expect(req!.comments.map((c) => c.body)).toEqual(['shorter subject']);
  });

  it('getComments filters the same way', async () => {
    linearMocks.getIssueComments.mockResolvedValue([stranger('approve'), op('approve'), agent('note')]);
    const coord = makeCoordinator([OP_ID]);
    await coord.init();
    const comments = await coord.getComments('i1');
    expect(comments.map((c) => c.userId)).toEqual([OP_ID, 'bot-id']);
  });
});

// `request` labels: a label carries no author on the issue itself, so with the allowlist set the Coordinator
// reads the issue history (attribution.ts) and leaves alone a request no operator asked for.
describe('Coordinator — request labels are attributed under the operator allowlist', () => {
  const OP_ID = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  type Person = { id: string; email: string | null };
  const op: Person = { id: OP_ID, email: null };
  const stranger: Person = { id: 'not-listed', email: 'robin@elsewhere.example' };
  const engine: Person = { id: 'engine-id', email: null };
  const reqIssue = (id: string) => ({ id, identifier: `GTM-${id}`, title: 'please check', body: 'the ask', stateName: 'Backlog', priority: 0,
    labels: [{ id: 'lb_req', name: 'request' }], comments: [] });
  const attribution = (o: { creator?: Person | null; history?: unknown[]; complete?: boolean } = {}) => ({
    creator: o.creator === undefined ? stranger : o.creator, labels: [{ id: 'lb_req', name: 'request' }], history: o.history ?? [], complete: o.complete ?? true,
  });
  const added = (by: Person | null, at = '2026-01-02T00:00:00Z') =>
    ({ createdAt: at, actor: by, addedLabelIds: ['lb_req'], updatedDescription: false, descriptionEditors: [], titleChanged: false });
  const edited = (by: Person | null, at: string) =>
    ({ createdAt: at, actor: by, addedLabelIds: [], updatedDescription: true, descriptionEditors: by ? [by] : [], titleChanged: false });

  function makeCoordinator(operators: string[]): Coordinator {
    return new Coordinator({ ...loadConfig(), linearTeamId: 'team_test', operatorLinearUsers: operators });
  }
  beforeEach(() => {
    process.env.LINEAR_API_KEY = 'test-key';
    for (const fn of Object.values(linearMocks)) fn.mockReset();
    linearMocks.ensureWorkflowStates.mockResolvedValue({});
    linearMocks.ensureLabels.mockResolvedValue({});
    linearMocks.getViewer.mockResolvedValue(engine);
  });
  afterEach(() => {
    delete process.env.LINEAR_API_KEY;
  });

  it('keeps a request an operator labelled and drops one a stranger labelled, with a gap', async () => {
    linearMocks.listLabeledIssues.mockResolvedValue([reqIssue('1'), reqIssue('2')]);
    linearMocks.getIssueAttribution.mockImplementation(async (id: string) =>
      attribution({ history: [added(id === '1' ? op : stranger)] }));
    const coord = makeCoordinator([OP_ID]);
    await coord.init();
    const out = await coord.listRequests();
    expect(out.map((i) => i.id)).toEqual(['1']);
    expect(coord.gaps.some((g) => /GTM-2\] request not acted on: the `request` label was added by someone not in GTM_OPERATOR_LINEAR_USERS/.test(g.message))).toBe(true);
    expect(linearMocks.setIssueLabels).not.toHaveBeenCalled(); // the label is left for the operator
  });

  it('drops a request whose description a stranger edited after the operator labelled it', async () => {
    linearMocks.listLabeledIssues.mockResolvedValue([reqIssue('1')]);
    linearMocks.getIssueAttribution.mockResolvedValue(attribution({ history: [added(op), edited(stranger, '2026-01-03T00:00:00Z')] }));
    const coord = makeCoordinator([OP_ID]);
    await coord.init();
    expect(await coord.listRequests()).toEqual([]);
    expect(coord.gaps.some((g) => /title or description was changed after/.test(g.message))).toBe(true);
  });

  it('the engine\'s own edits after the label do not void it', async () => {
    linearMocks.listLabeledIssues.mockResolvedValue([reqIssue('1')]);
    linearMocks.getIssueAttribution.mockResolvedValue(attribution({ history: [added(op), edited(engine, '2026-01-03T00:00:00Z')] }));
    const coord = makeCoordinator([OP_ID]);
    await coord.init();
    expect((await coord.listRequests()).map((i) => i.id)).toEqual(['1']);
  });

  it('when the engine\'s own user cannot be read, its edits count as anyone else\'s', async () => {
    linearMocks.getViewer.mockRejectedValue(new Error('linear 500'));
    linearMocks.listLabeledIssues.mockResolvedValue([reqIssue('1')]);
    linearMocks.getIssueAttribution.mockResolvedValue(attribution({ history: [added(op), edited(engine, '2026-01-03T00:00:00Z')] }));
    const coord = makeCoordinator([OP_ID]);
    await coord.init();
    expect(await coord.listRequests()).toEqual([]);
    expect(coord.gaps.some((g) => /engine's own Linear user/.test(g.message))).toBe(true);
  });

  it('a history read failure drops the ticket rather than trusting it', async () => {
    linearMocks.listLabeledIssues.mockResolvedValue([reqIssue('1')]);
    linearMocks.getIssueAttribution.mockRejectedValue(new Error('linear 500'));
    const coord = makeCoordinator([OP_ID]);
    await coord.init();
    expect(await coord.listRequests()).toEqual([]);
    expect(coord.gaps.some((g) => /history could not be read: linear 500/.test(g.message))).toBe(true);
  });

  it('without the allowlist nothing is looked up and every request is kept', async () => {
    linearMocks.listLabeledIssues.mockResolvedValue([reqIssue('1')]);
    const coord = makeCoordinator([]);
    await coord.init();
    expect((await coord.listRequests()).map((i) => i.id)).toEqual(['1']);
    expect(linearMocks.getIssueAttribution).not.toHaveBeenCalled();
    expect(linearMocks.getViewer).not.toHaveBeenCalled();
  });
});

// Operator labels on the board (approved, positive, meeting, linkedin-sent, disp-*): under the allowlist the
// Coordinator marks the ones no listed operator added, and leaves the label list itself alone.
describe('Coordinator — operator labels are attributed under the operator allowlist', () => {
  const OP_ID = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  type Person = { id: string; email: string | null };
  const op: Person = { id: OP_ID, email: null };
  const stranger: Person = { id: 'not-listed', email: 'robin@elsewhere.example' };
  const LABELS = [{ id: 'lb_app', name: 'approved' }, { id: 'lb_pos', name: 'positive' }, { id: 'lb_hold', name: 'hold' }];
  const card = (labels = LABELS) => ({ id: 'i1', identifier: 'GTM-1', title: 'Northwind Labs', stateName: 'Ready for Review', stateType: 'started', labels, comments: [] });
  const added = (by: Person, ids: string[]) =>
    ({ createdAt: '2026-01-02T00:00:00Z', actor: by, addedLabelIds: ids, updatedDescription: false, descriptionEditors: [], titleChanged: false });

  function makeCoordinator(operators: string[]): Coordinator {
    return new Coordinator({ ...loadConfig(), linearTeamId: 'team_test', operatorLinearUsers: operators });
  }
  beforeEach(() => {
    process.env.LINEAR_API_KEY = 'test-key';
    for (const fn of Object.values(linearMocks)) fn.mockReset();
    linearMocks.ensureWorkflowStates.mockResolvedValue({});
    linearMocks.ensureLabels.mockResolvedValue({});
    linearMocks.getViewer.mockResolvedValue({ id: 'engine-id', email: null });
  });
  afterEach(() => {
    delete process.env.LINEAR_API_KEY;
  });

  it('marks a label a stranger added, keeps the one an operator added, and never touches hold', async () => {
    linearMocks.listTeamIssuesWithSignals.mockResolvedValue([card()]);
    linearMocks.getIssueAttribution.mockResolvedValue({
      creator: stranger, labels: LABELS, complete: true, history: [added(op, ['lb_app']), added(stranger, ['lb_pos', 'lb_hold'])],
    });
    const coord = makeCoordinator([OP_ID]);
    await coord.init();
    const [issue] = await coord.listSignals();
    expect(issue!.unattributedLabels).toEqual(['positive']);
    expect(issue!.labels).toEqual(LABELS); // written back by callers with setLabels, so never trimmed
    expect(coord.gaps.filter((g) => /GTM-1\] `positive` label not acted on: the `positive` label was added by someone not in/.test(g.message))).toHaveLength(1);
  });

  it('reads each ticket\'s history once and reports each mark once, however often the board is read', async () => {
    linearMocks.listTeamIssuesWithSignals.mockResolvedValue([card()]);
    linearMocks.getIssueAttribution.mockResolvedValue({ creator: stranger, labels: LABELS, complete: true, history: [] });
    const coord = makeCoordinator([OP_ID]);
    await coord.init();
    await coord.listSignals();
    const [again] = await coord.listSignals();
    expect(again!.unattributedLabels).toEqual(['approved', 'positive']);
    expect(linearMocks.getIssueAttribution).toHaveBeenCalledTimes(1);
    expect(coord.gaps.filter((g) => /label not acted on/.test(g.message))).toHaveLength(2);
  });

  it('a history read failure marks every operator label on the ticket', async () => {
    linearMocks.listTeamIssuesWithSignals.mockResolvedValue([card()]);
    linearMocks.getIssueAttribution.mockRejectedValue(new Error('linear 500'));
    const coord = makeCoordinator([OP_ID]);
    await coord.init();
    const [issue] = await coord.listSignals();
    expect(issue!.unattributedLabels).toEqual(['approved', 'positive']);
    expect(coord.gaps.some((g) => /history could not be read: linear 500/.test(g.message))).toBe(true);
  });

  it('a ticket with no operator label, or no allowlist, needs no history read', async () => {
    linearMocks.listTeamIssuesWithSignals.mockResolvedValue([card([{ id: 'lb_hold', name: 'hold' }]), { ...card(), id: 'i2', identifier: 'GTM-2' }]);
    const listed = makeCoordinator([OP_ID]);
    linearMocks.getIssueAttribution.mockResolvedValue({ creator: op, labels: LABELS, complete: true, history: [] });
    await listed.init();
    const out = await listed.listSignals();
    expect(linearMocks.getIssueAttribution).toHaveBeenCalledTimes(1);
    expect(linearMocks.getIssueAttribution).toHaveBeenCalledWith('i2');
    expect(out.every((i) => i.unattributedLabels === undefined)).toBe(true); // the creator (an operator) added them

    linearMocks.getIssueAttribution.mockClear();
    const open = makeCoordinator([]);
    await open.init();
    await open.listSignals();
    expect(linearMocks.getIssueAttribution).not.toHaveBeenCalled();
  });
});

// A move to the Approved column: under the allowlist it counts only when an operator made it, or the engine
// made it to mirror an operator's approval.
describe('Coordinator — moves to Approved are attributed under the operator allowlist', () => {
  const OP_ID = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  type Person = { id: string; email: string | null };
  const op: Person = { id: OP_ID, email: null };
  const stranger: Person = { id: 'not-listed', email: 'robin@elsewhere.example' };
  const engine: Person = { id: 'engine-id', email: null };
  const APPROVED = [{ id: 'lb_app', name: 'approved' }];
  const card = (labels: Array<{ id: string; name: string }> = []) =>
    ({ id: 'i1', identifier: 'GTM-1', title: 'Northwind Labs', stateName: 'Approved', stateType: 'started', labels, comments: [] });
  const moved = (by: Person | null, to = 'Approved', at = '2026-01-02T00:00:00Z') =>
    ({ createdAt: at, actor: by, addedLabelIds: [], updatedDescription: false, descriptionEditors: [], titleChanged: false, toStateName: to });
  const history = (entries: unknown[], creator: Person = stranger) => ({ creator, labels: APPROVED, complete: true, history: entries });

  function makeCoordinator(operators: string[]): Coordinator {
    return new Coordinator({ ...loadConfig(), linearTeamId: 'team_test', operatorLinearUsers: operators });
  }
  beforeEach(() => {
    process.env.LINEAR_API_KEY = 'test-key';
    for (const fn of Object.values(linearMocks)) fn.mockReset();
    linearMocks.ensureWorkflowStates.mockResolvedValue({});
    linearMocks.ensureLabels.mockResolvedValue({});
    linearMocks.getViewer.mockResolvedValue(engine);
  });
  afterEach(() => {
    delete process.env.LINEAR_API_KEY;
  });

  async function read(entries: unknown[], labels: Array<{ id: string; name: string }> = []) {
    linearMocks.listTeamIssuesWithSignals.mockResolvedValue([card(labels)]);
    linearMocks.getIssueAttribution.mockResolvedValue(history(entries));
    const coord = makeCoordinator([OP_ID]);
    await coord.init();
    const [issue] = await coord.listSignals();
    return { issue: issue!, coord };
  }

  it('the last move into Approved decides: an operator\'s counts, a stranger\'s does not', async () => {
    expect((await read([moved(op)])).issue.approvedMove).toEqual({ attributed: true });
    const { issue } = await read([moved(op, 'Approved', '2026-01-01T00:00:00Z'), moved(stranger, 'Held', '2026-01-02T00:00:00Z'), moved(stranger, 'Approved', '2026-01-03T00:00:00Z')]);
    expect(issue.approvedMove).toEqual({ attributed: false, reason: expect.stringContaining('moved to Approved by someone not in') });
  });

  it('the engine mirroring an operator\'s approval counts, for the move and for its `approved` label', async () => {
    const mirror = { ...moved(engine), addedLabelIds: ['lb_app'] };
    const { issue, coord } = await read([mirror], APPROVED);
    expect(issue.approvedMove).toEqual({ attributed: true });
    expect(issue.unattributedLabels).toBeUndefined();
    expect(coord.gaps.some((g) => /label not acted on/.test(g.message))).toBe(false);
  });

  it('a move by an integration with no user, or a history read failure, does not count', async () => {
    expect((await read([moved(null)])).issue.approvedMove?.attributed).toBe(false);
    linearMocks.listTeamIssuesWithSignals.mockResolvedValue([card()]);
    linearMocks.getIssueAttribution.mockRejectedValue(new Error('linear 500'));
    const coord = makeCoordinator([OP_ID]);
    await coord.init();
    const [issue] = await coord.listSignals();
    expect(issue!.approvedMove).toEqual({ attributed: false, reason: expect.stringContaining('linear 500') });
  });

  it('a card created in Approved counts as its creator\'s', async () => {
    linearMocks.listTeamIssuesWithSignals.mockResolvedValue([card()]);
    linearMocks.getIssueAttribution.mockResolvedValue(history([], op));
    const coord = makeCoordinator([OP_ID]);
    await coord.init();
    const [issue] = await coord.listSignals();
    expect(issue!.approvedMove).toEqual({ attributed: true });
  });

  it('the engine\'s `request` and other non-mirrored labels still need an operator', async () => {
    const LABELS = [{ id: 'lb_pos', name: 'positive' }];
    linearMocks.listTeamIssuesWithSignals.mockResolvedValue([{ ...card(LABELS), stateName: 'In Sequence' }]);
    linearMocks.getIssueAttribution.mockResolvedValue({ creator: stranger, labels: LABELS, complete: true, history: [{ ...moved(engine, 'In Sequence'), addedLabelIds: ['lb_pos'] }] });
    const coord = makeCoordinator([OP_ID]);
    await coord.init();
    const [issue] = await coord.listSignals();
    expect(issue!.unattributedLabels).toEqual(['positive']);
    expect(issue!.approvedMove).toBeUndefined();
  });
});
