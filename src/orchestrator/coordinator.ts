// Linear coordinator — resilient wrapper the PM uses for ticket lifecycle + brief delivery.
//
// If Linear isn't configured (no LINEAR_API_KEY / placeholder team id), every method becomes a
// no-op that records a gap, so the pipeline degrades gracefully instead of aborting.

import type { GapEntry } from '../pipeline/types';
import type { Config } from '../config';
import {
  createTicket,
  setIssuePriority,
  transitionTicket,
  ensureWorkflowStates,
  addComment,
  findIssueByTitle,
  updateIssueBody,
  updateIssueTitle,
  ensureLabels,
  listTeamIssuesWithSignals,
  listIssuesInStates,
  listIssuesInState,
  getIssueLabelIds,
  getIssueState,
  getIssueComments,
  listLabeledIssues,
  setIssueLabels,
  getIssueAttribution,
  getViewer,
  type WorkflowStateSpec,
  type LabelSpec,
  type TeamIssueSignal,
  type LabeledIssue,
  type IssueCommentRef,
} from '../integrations/linear';
import { getContactTicketId, setContactTicketId } from '../integrations/supabase';
import { DISPOSITION_GESTURE_LABELS } from './disposition';
import { scopeCommentsToOperators } from './gesture';
import { labelAttribution, stateAttribution, ATTRIBUTED_GESTURE_LABELS, type IssueAttribution } from './attribution';
import { gap, errMsg } from '../pipeline/util';

/** The ticket lifecycle — created on the team if missing. 'Approved' and 'Held' are the operator's
 *  decision states (interaction layer): a prospect lands in 'Ready for Review', and the operator moves it
 *  to 'Approved' or 'Held'. */
export const WORKFLOW_STATES: WorkflowStateSpec[] = [
  { name: 'Sourced', type: 'unstarted', color: '#95a2b3' },
  { name: 'Qualified', type: 'started', color: '#4ea7fc' },
  { name: 'Drafting', type: 'started', color: '#f2c94c' },
  { name: 'QA', type: 'started', color: '#f2994a' },
  { name: 'PM Review', type: 'started', color: '#bb87fc' },
  { name: 'Ready for Review', type: 'started', color: '#5e6ad2' },
  { name: 'Approved', type: 'completed', color: '#4cb782' },
  // After an approved draft is staged to Gmail (Phase B/C), the ticket moves here — out of the 'Approved'
  // queue so the approval reader stops re-processing it, and into a clear "drafts staged, send by hand"
  // queue. 'started' (In Progress) = action still owed (the operator sends). See approvals.ts staging.
  { name: 'Staged', type: 'started', color: '#0fb8a8' },
  // Board flow: after the operator SENDS Touch-1 (auto-detected, intake.ts), the card moves here
  // — the ONE monitored column for live sequences. Sorted by Priority: a due follow-up turns Urgent and floats
  // to the top (carrying the draft + fresh hook + recommendation on the ticket); a sent card waiting out the
  // cadence sits Medium; an exhausted one sinks to None. 'started' so action is still owed (the next send).
  { name: 'In Sequence', type: 'started', color: '#7b61ff' },
  // Exhaustion → re-engagement. A snooze parking-lot: a sequence that ran out with no reply and was
  // dispositioned 'timeout' lands here at priority None (the operator never scrolls it), and only becomes visible
  // again by LEAVING it when re_engage_at fires (the timeout scheduler re-qualifies the same contact). 'started'
  // so it reads as still-in-flight, not a terminal — re-engagement is a fork, not a grave.
  { name: 'Timeout', type: 'started', color: '#56707d' },
  // A thread-matched reply is the WIN path (toward positive/meeting) — a SEPARATE terminal from the manual-stop
  // 'Held' bucket. 'completed' so it reads as a win, not a cancellation.
  { name: 'Replied', type: 'completed', color: '#26a269' },
  { name: 'Held', type: 'canceled', color: '#e2483d' },
  // Terminal buckets: the pipeline moves any card it cannot advance OUT of its
  // WIP column into one of these, carrying a reason LABEL + a PM comment — so the WIP columns never
  // accumulate stranded cards. 'Trash' = unsalvageable (no draft, fabricated claim); 'Canceled' = valid
  // lead but this draft/cycle is rejected (claim overreach, stale trigger, generic QA/PM hold); 'Done' =
  // handled ad-hoc requests. 'Canceled'/'Done' are Linear defaults, but we DECLARE them here so
  // ensureWorkflowStates recreates them like every other transition target — self-healing instead of a
  // silent no-op if a board ever renames them. 'Held' stays the operator's manual-hold bucket.
  { name: 'Trash', type: 'canceled', color: '#6b7280' },
  { name: 'Canceled', type: 'canceled', color: '#95a2b3' },
  { name: 'Done', type: 'completed', color: '#5e6ad2' },
];
export const LIFECYCLE = WORKFLOW_STATES.map((s) => s.name);

/** Dedicated home for the daily Morning Brief — its OWN column, separate from the prospect lifecycle,
 *  so the brief never blends in with prospect tickets. */
export const BRIEF_STATE: WorkflowStateSpec = { name: 'Daily Brief', type: 'backlog', color: '#26b5ce' };

/** The operator's approval/hold labels (interaction layer) — state, label, OR comment is a valid gesture. */
export const APPROVAL_LABELS: LabelSpec[] = [
  { name: 'approved', color: '#4cb782' },
  { name: 'hold', color: '#e2483d' },
];

/** System-applied label (NOT an operator gesture): set when a draft is staged to Gmail, REPLACING 'approved'
 *  so the approved tag can't re-queue the ticket in a future approval batch. The 'Staged' state is the
 *  primary barrier; this label makes the board legible at a glance. */
export const STAGED_LABEL: LabelSpec = { name: 'staged', color: '#0fb8a8' };

/** Requests-lane label: the operator tags an ad-hoc ask `request`; the PM REMOVES it on completion so
 *  it isn't re-picked (the operator re-adds `request` to ask for more). The label's presence is the
 *  sole idempotency signal. */
export const REQUEST_LABELS: LabelSpec[] = [{ name: 'request', color: '#9b59b6' }];

/** Board-flow labels — legibility/filtering for the In Sequence column (priority is the sort
 *  lever, a label can't order a column). `follow-up-due`: a fresh follow-up is staged, your send is owed (set
 *  with Urgent priority). `sequence-done`: all touches spent, no reply (set with None). `awaiting-send`: a
 *  touch was staged but no send detected after the 48h grace — the only window into a stalled clock.
 *  `bounced` (migration 0021): a delivery bounce came back on this contact's thread — the address is dead,
 *  the sequence was stopped, and the operator needs to fix the address or close the lead (set with Urgent).
 *  `follow-up-held`: the scheduler could NOT stage a due follow-up (QA flag, draft/QA failure, thread/recipient
 *  gap, cap) — the touch silently retries next run, so this surfaces the stall on the card (the label's presence
 *  is the idempotency latch — the comment posts only when it's freshly added; cleared on a successful stage or stop). */
export const SEQUENCE_LABELS: LabelSpec[] = [
  { name: 'follow-up-due', color: '#f2994a' },
  { name: 'sequence-done', color: '#95a2b3' },
  { name: 'awaiting-send', color: '#eb5757' },
  { name: 'bounced', color: '#e2483d' },
  { name: 'follow-up-held', color: '#e2b93b' },
];

/** Exhaustion-disposition labels. `needs-disposition` (functional): a sequence ran out with no reply and
 *  owes a fork decision — set with Urgent so its In Sequence card floats to the TOP (exactly like a due follow-up).
 *  `timeout` (functional): marks a card parked in the Timeout column. The three `disp-*` are read-only operator
 *  GESTURES (same class as `approved`/`hold`) — the operator drops one to OVERRIDE the PM's recommendation; the
 *  7-day grace otherwise auto-applies Timeout. Resolution (parsing the gestures + enacting) lives in
 *  disposition.ts and disposition-enact.ts. */
export const DISPOSITION_LABELS: LabelSpec[] = [
  { name: 'needs-disposition', color: '#eb5757' },
  { name: 'timeout', color: '#56707d' },
  { name: 'disp-close', color: '#95a2b3' },
  { name: 'disp-timeout', color: '#56707d' },
  { name: 'disp-multithread', color: '#bb87fc' },
];

/** Channel labels (email / linkedin / x) so the board + tracking agents can SEE and FILTER which channel
 *  a card is being worked on — a label is scannable where body text is not. Applied at ticket open from the AE's assignedChannel (a card may gain more than one over its
 *  life as channels are tried). Names MUST match the Channel union ('email'|'linkedin'|'x'). */
export const CHANNEL_LABELS: LabelSpec[] = [
  { name: 'email', color: '#4ea7fc' },
  { name: 'linkedin', color: '#0a66c2' },
  { name: 'x', color: '#1d1d1f' },
];

/** The operator's LinkedIn-send DECLARATION gesture. A LinkedIn DM has NO inbox signal (unlike an
 *  email, which intake detects), so the only way the engine learns a Touch-1 went out is the operator dropping
 *  this label (or a `linkedin-sent` comment) on the card. reconcileLinkedinSends reads it to ignite the cadence
 *  clock. DISTINCT from the `linkedin` CHANNEL_LABEL (which only marks the card's chosen channel): this is an
 *  ACTION gesture, in the same class as `approved`/`hold`. Deliberately spelled out (`linkedin-sent`, not
 *  `li-sent`). The label PERSISTS, so ignition MUST be insert-once (see reconcileLinkedinSends). */
export const LINKEDIN_SENT_LABEL: LabelSpec = { name: 'linkedin-sent', color: '#0a66c2' };

/** Pipeline-reject categories + their board routing. Every card the pipeline
 *  can't advance is moved to a terminal STATE with a reason LABEL, so a held card explains itself and the
 *  WIP columns stay empty. 'Trash' = unsalvageable; 'Canceled' = valid lead, this draft/cycle rejected. */
export type HoldCategory = 'no-draft' | 'hallucination' | 'unsupported-claim' | 'stale-trigger' | 'qa-fail' | 'pm-hold';
export const HOLD_ROUTING: Record<HoldCategory, { label: string; state: 'Trash' | 'Canceled' }> = {
  'no-draft': { label: 'no-draft', state: 'Trash' },
  hallucination: { label: 'hallucination', state: 'Trash' },
  'unsupported-claim': { label: 'unsupported-claim', state: 'Canceled' },
  'stale-trigger': { label: 'stale-trigger', state: 'Canceled' },
  'qa-fail': { label: 'qa-fail', state: 'Canceled' },
  'pm-hold': { label: 'pm-hold', state: 'Canceled' },
};
export const HOLD_LABELS: LabelSpec[] = [
  { name: 'no-draft', color: '#6b7280' },
  { name: 'hallucination', color: '#eb5757' },
  { name: 'unsupported-claim', color: '#f2994a' },
  { name: 'stale-trigger', color: '#f2c94c' },
  { name: 'qa-fail', color: '#e2483d' },
  { name: 'pm-hold', color: '#bb87fc' },
];

/** Map a free-form QA flag set to a hold category (QA fails never reach the PM agent, so the bucket is
 *  derived from the guardrail/reason text). Only TRUE fabrication is unsalvageable → 'hallucination'
 *  (Trash). Doc-traceability / uncited / overreach failures are RECOVERABLE claim problems → 'unsupported-
 *  claim' (Canceled), so they must NOT match the hallucination branch. Outdated → 'stale-trigger'; else
 *  → 'qa-fail'. */
export function classifyQaHold(flags: { reason: string; guardrail?: string }[]): HoldCategory {
  const text = flags.map((f) => `${f.guardrail ?? ''} ${f.reason}`).join(' ').toLowerCase();
  if (/fabricat|halluc|made[- ]?up|invent(ed|s)?\b|fictitious|wholly false/.test(text)) return 'hallucination';
  if (/stale|outdated|concluded|already (happened|passed|over)|past event|freshness|no[- ]stale|out[- ]of[- ]date|laps(e|ed|es|ing)|expir|not[- ]renew|non[- ]renew|unrenew|no longer (active|forward|live)|final term|forward[- ]active|signal currency/.test(text)) return 'stale-trigger';
  if (/unsupported|overreach|not supported|cannot be traced|untraceable|unverif|no source|uncited|not in (the )?capab|verified[- ]facts?|overstat|does ?n[o']?t trace|can ?n[o']?t trace/.test(text)) return 'unsupported-claim';
  return 'qa-fail';
}

/** States the approval reader scans for operator gestures: the review queue + already-decided tickets (so
 *  a desynced board re-converges). Earlier pipeline states + the Daily Brief column are excluded (no
 *  decision lives there). NOTE: PM/QA/no-draft holds are TERMINAL — the pipeline moves them to
 *  'Trash'/'Canceled', which are NOT scanned. So a label/comment gesture alone does not revive a held card; to re-open one, drag it back to a decidable state (or re-source the
 *  contact, which clears its hold labels). 'PM Review' stays listed only because a card sits there
 *  transiently during reviewOne. */
// 'Staged' is scanned too — not for an approve/hold decision (the staging step is terminal for that axis),
// but so the reader still reconciles positive/meeting OUTCOME gestures on staged tickets, and so a NEW hold
// can move a staged ticket back. The approve-skip guard lives in processApprovals.
// 'In Sequence' is scanned too: a live sequence's card lives there, and the operator can drop a
// hold/positive/meeting gesture on it. WITHOUT this the gesture is silently dropped and the sequence keeps
// emailing a prospect the operator told it to stop — so the manual-hold path (processApprovals) must see it.
// 'Timeout' is scanned too: a parked card can still take a `disp-*`/`hold` gesture (e.g. the operator
// changes their mind inside the parking lot), and the timeout scheduler reconciles outcome gestures there.
export const DECIDABLE_STATES = ['PM Review', 'Ready for Review', 'Approved', 'Staged', 'In Sequence', 'Timeout', 'Held'];

/** Lead-lifecycle states a `request`-labeled ticket may be sitting ON. When the
 *  operator drops the `request` label on a LIVE LEAD card (a prospect somewhere in its lifecycle —
 *  Staged / In Sequence / Timeout / Drafting / Ready for Review / …), fulfilling that ad-hoc ask must
 *  NOT yank the card out of its column: the close-out posts the deliverable + strips the label but LEAVES
 *  the card where it is, so its sequence/lifecycle continues uninterrupted. Only a STANDALONE request
 *  ticket (one the operator created purely to ask something — it sits OUTSIDE the lead lifecycle, e.g.
 *  Linear's default Backlog/Triage, so its name is not in this set) closes to 'Done'. Derived from the
 *  lifecycle minus the terminal buckets: a card already in Trash/Canceled/Done is resolved/dead (never
 *  needs preserving), and 'Done' is exactly where a standalone request is meant to land. */
export const REQUEST_LIFECYCLE_STATES = LIFECYCLE.filter((s) => s !== 'Trash' && s !== 'Canceled' && s !== 'Done');

export class Coordinator {
  readonly gaps: GapEntry[] = [];
  private states: Record<string, string> | null = null;
  private labels: Record<string, string> = {};
  private readonly enabled: boolean;

  constructor(private readonly config: Config) {
    // A blank team id, or the `<...>` placeholder from an old example file, means Linear is not configured.
    const teamId = config.linearTeamId.trim();
    this.enabled = Boolean(process.env.LINEAR_API_KEY) && teamId !== '' && !teamId.startsWith('<');
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  /** Every comment this class hands a reader passes through here: with GTM_OPERATOR_LINEAR_USERS set,
   *  comments from anyone else are dropped (agent-headed posts are kept), so no lane can read a gesture or
   *  an ask from an unlisted board member. See gesture.ts scopeCommentsToOperators. */
  private operatorComments<T extends { comments: IssueCommentRef[]; fetchedCommentCount?: number }>(issue: T): T {
    return scopeCommentsToOperators(issue, this.config.operatorLinearUsers ?? []);
  }

  /** The Linear user the engine's API key acts as, read once. Null when it cannot be read: the engine's own
   *  edits then count as anyone else's, which can only drop a ticket, never admit one. */
  private viewer: Promise<{ id: string; email: string | null } | null> | null = null;

  /** The engine's own Linear user as lowercased id and email, for attribution.ts: its edits to a ticket
   *  are allowed, but it never counts as the one who added a label. */
  private async engineIdentity(): Promise<string[]> {
    if (!this.viewer) {
      this.viewer = getViewer().catch((e: unknown) => {
        this.gaps.push(gap('coordinator', `could not read the engine's own Linear user (its edits will not count as trusted): ${errMsg(e)}`));
        return null;
      });
    }
    const v = await this.viewer;
    return v ? [v.id.toLowerCase(), ...(v.email ? [v.email.toLowerCase()] : [])] : [];
  }

  /** Issue histories read this process, by issue id: each ticket's history is read once per run. */
  private histories = new Map<string, Promise<IssueAttribution>>();
  /** Label drops already reported, so a ticket read twice in one run is reported once. */
  private reportedDrops = new Set<string>();

  private issueHistory(issueId: string): Promise<IssueAttribution> {
    let h = this.histories.get(issueId);
    if (!h) {
      h = getIssueAttribution(issueId);
      this.histories.set(issueId, h);
      h.catch(() => this.histories.delete(issueId)); // a failed read is retried by the next caller
    }
    return h;
  }

  /**
   * With GTM_OPERATOR_LINEAR_USERS set, check who put each card's operator labels (ATTRIBUTED_GESTURE_LABELS) on
   * it and, for a card in the Approved column, who moved it there. Labels no listed operator added are marked
   * (`unattributedLabels`) so the gesture readers skip them (attribution.ts gestureLabelNames); the label list
   * itself is not changed, because callers write it back with setLabels and a dropped label must stay on the
   * ticket. Each marked label is reported once as a gap. A card in Approved gets `approvedMove`, which
   * decisionFor reads. The engine's own `approved` label and move to Approved count, since approvals.ts writes
   * them only to mirror an operator's approval. A ticket whose history cannot be read gets every check
   * refused. Without the list, issues pass through unchanged.
   */
  private async scopeGestureLabels(issues: TeamIssueSignal[]): Promise<TeamIssueSignal[]> {
    const operators = this.config.operatorLinearUsers ?? [];
    if (operators.length === 0) return issues;
    const watched = new Set<string>(ATTRIBUTED_GESTURE_LABELS);
    let engine: string[] | null = null;
    const out: TeamIssueSignal[] = [];
    for (const issue of issues) {
      const present = [...new Set(issue.labels.map((l) => l.name.toLowerCase()).filter((n) => watched.has(n)))];
      const inApproved = issue.stateName === 'Approved';
      if (present.length === 0 && !inApproved) {
        out.push(issue);
        continue;
      }
      engine ??= await this.engineIdentity();
      const reasons = new Map<string, string>();
      let approvedMove: { attributed: boolean; reason?: string } | undefined;
      try {
        const history = await this.issueHistory(issue.id);
        for (const name of present) {
          const verdict = labelAttribution(history, name, operators, { checkEdits: false, engine, engineAdds: name === 'approved' });
          if (!verdict.ok) reasons.set(name, verdict.reason);
        }
        if (inApproved) {
          const verdict = stateAttribution(history, 'Approved', operators, engine);
          approvedMove = verdict.ok ? { attributed: true } : { attributed: false, reason: verdict.reason };
        }
      } catch (e) {
        const why = `its history could not be read: ${errMsg(e)}`;
        for (const name of present) reasons.set(name, why);
        if (inApproved) approvedMove = { attributed: false, reason: why };
      }
      for (const [name, reason] of reasons) {
        const key = `${issue.id}|${name}`;
        if (this.reportedDrops.has(key)) continue;
        this.reportedDrops.add(key);
        this.gaps.push(gap('coordinator', `[${issue.identifier}] \`${name}\` label not acted on: ${reason}`));
      }
      out.push({
        ...issue,
        ...(reasons.size > 0 ? { unattributedLabels: [...reasons.keys()] } : {}),
        ...(approvedMove ? { approvedMove } : {}),
      });
    }
    return out;
  }

  /**
   * With GTM_OPERATOR_LINEAR_USERS set, keep only the tickets whose `labelName` label a listed operator added
   * and whose title and description nobody outside the list has changed since (attribution.ts has the rule).
   * Every other ticket is dropped with its reason, for the caller to report; a ticket whose history cannot
   * be read is dropped too. Without the list, every ticket is kept.
   */
  async keepOperatorLabelled<T extends { id: string; title: string; identifier?: string }>(
    issues: T[],
    labelName: string,
  ): Promise<{ kept: T[]; dropped: Array<{ issue: T; reason: string }> }> {
    const operators = this.config.operatorLinearUsers ?? [];
    if (operators.length === 0) return { kept: issues, dropped: [] };
    if (!this.enabled) return { kept: [], dropped: issues.map((issue) => ({ issue, reason: 'Linear is not configured, so who added the label cannot be checked' })) };
    const engine = await this.engineIdentity();
    const kept: T[] = [];
    const dropped: Array<{ issue: T; reason: string }> = [];
    for (const issue of issues) {
      try {
        const verdict = labelAttribution(await this.issueHistory(issue.id), labelName, operators, { engine });
        if (verdict.ok) kept.push(issue);
        else dropped.push({ issue, reason: verdict.reason });
      } catch (e) {
        dropped.push({ issue, reason: `its history could not be read: ${errMsg(e)}` });
      }
    }
    return { kept, dropped };
  }

  async init(): Promise<void> {
    if (!this.enabled) {
      this.gaps.push(gap('coordinator', 'Linear not configured — ticket lifecycle + brief delivery skipped'));
      return;
    }
    try {
      // Idempotently ensure the lifecycle states + the Daily Brief column exist, then cache name → id.
      this.states = await ensureWorkflowStates(this.config.linearTeamId, [...WORKFLOW_STATES, BRIEF_STATE]);
    } catch (e) {
      this.gaps.push(gap('coordinator', `linear states setup failed: ${errMsg(e)}`));
    }
    try {
      // Idempotently ensure the interaction-layer labels exist (approval gestures + requests lane + staged +
      // the pipeline-reject reason labels used by holdTicket).
      this.labels = await ensureLabels(this.config.linearTeamId, [...APPROVAL_LABELS, ...REQUEST_LABELS, STAGED_LABEL, ...HOLD_LABELS, ...SEQUENCE_LABELS, ...DISPOSITION_LABELS, ...CHANNEL_LABELS, LINKEDIN_SENT_LABEL]);
    } catch (e) {
      this.gaps.push(gap('coordinator', `linear labels setup failed: ${errMsg(e)}`));
    }
  }

  /** List the ad-hoc request lane (tickets labeled `request`) for the requests router. With
   *  GTM_OPERATOR_LINEAR_USERS set, a ticket whose `request` label is not attributed to an operator is left
   *  alone (label kept) and reported. */
  async listRequests(): Promise<LabeledIssue[]> {
    if (!this.enabled) return [];
    let issues: LabeledIssue[];
    try {
      issues = (await listLabeledIssues(this.config.linearTeamId, 'request')).map((i) => this.operatorComments(i));
    } catch (e) {
      this.gaps.push(gap('coordinator', `listRequests failed: ${errMsg(e)}`));
      return [];
    }
    const { kept, dropped } = await this.keepOperatorLabelled(issues, 'request');
    for (const d of dropped) this.gaps.push(gap('coordinator', `[${d.issue.identifier}] request not acted on: ${d.reason}`));
    return kept;
  }

  /** PM Review queue (GTM_PM_REVIEW_QUEUE) — issues sitting in the 'PM Review' COLUMN, worked as a queue
   *  (orchestrator/requests.ts processPmReviewQueue), distinct from listRequests (which selects by the
   *  `request` LABEL). Only ever called when config.pmReviewQueueEnabled is true — that check is the
   *  CALLER's job (this method itself has no flag gate), so flag-off means this is simply never invoked
   *  and issues ZERO Linear reads. */
  async listPmReviewCards(): Promise<LabeledIssue[]> {
    if (!this.enabled) return [];
    try {
      return (await listIssuesInState(this.config.linearTeamId, 'PM Review')).map((i) => this.operatorComments(i));
    } catch (e) {
      this.gaps.push(gap('coordinator', `listPmReviewCards failed: ${errMsg(e)}`));
      return [];
    }
  }

  /** Label id by name (interaction layer); undefined if labels aren't set up. */
  labelId(name: string): string | undefined {
    return this.labels[name];
  }

  /** List the team's issues with their state/labels/comments (approval-signal reading). Under
   *  GTM_OPERATOR_LINEAR_USERS, comments from anyone else are dropped and operator labels no listed operator
   *  added are marked unattributed (scopeGestureLabels). */
  async listSignals(): Promise<TeamIssueSignal[]> {
    if (!this.enabled) return [];
    let issues: TeamIssueSignal[];
    try {
      issues = (await listTeamIssuesWithSignals(this.config.linearTeamId, DECIDABLE_STATES)).map((i) => this.operatorComments(i));
    } catch (e) {
      this.gaps.push(gap('coordinator', `listSignals failed: ${errMsg(e)}`));
      return [];
    }
    return this.scopeGestureLabels(issues);
  }

  /** Replace an issue's label set — pass the union of current + new ids to ADD a label. Returns
   *  whether the write succeeded, so a caller can use a label as a reliable idempotency barrier. */
  async setLabels(issueId: string, labelIds: string[]): Promise<boolean> {
    if (!this.enabled) return false;
    try {
      await setIssueLabels(issueId, labelIds);
      return true;
    } catch (e) {
      this.gaps.push(gap('coordinator', `setLabels failed: ${errMsg(e)}`));
      return false;
    }
  }

  /** Set an issue's Linear priority (the board sort lever): 1=Urgent … 4=Low, 0=None. The In Sequence
   *  column is sorted by Priority, so a due follow-up bumped to Urgent floats to the top. Best-effort. */
  async setPriority(issueId: string, priority: number): Promise<void> {
    if (!this.enabled) return;
    try {
      await setIssuePriority(issueId, priority);
    } catch (e) {
      this.gaps.push(gap('coordinator', `setPriority failed: ${errMsg(e)}`));
    }
  }

  /** Add ONE named label to an issue, preserving its other labels. Fetches the current set and
   *  unions in the label id — so it composes with `staged`/etc. A no-op if the label already present, the
   *  label isn't set up, or Linear is off. Best-effort; returns whether the label is now (or was already) on. */
  async addLabel(issueId: string, name: string): Promise<boolean> {
    const id = this.labels[name];
    if (!this.enabled || !id) return false;
    try {
      const current = await getIssueLabelIds(issueId);
      if (current.some((l) => l.id === id)) return true;
      return await this.setLabels(issueId, [...new Set([...current.map((l) => l.id), id])]);
    } catch (e) {
      this.gaps.push(gap('coordinator', `addLabel(${name}) failed: ${errMsg(e)}`));
      return false;
    }
  }

  /** Remove ONE named label from an issue, preserving the rest. A no-op if absent/not-set-up/off. */
  async removeLabel(issueId: string, name: string): Promise<boolean> {
    const id = this.labels[name];
    if (!this.enabled || !id) return false;
    try {
      const current = await getIssueLabelIds(issueId);
      if (!current.some((l) => l.id === id)) return true;
      return await this.setLabels(issueId, current.map((l) => l.id).filter((x) => x !== id));
    } catch (e) {
      this.gaps.push(gap('coordinator', `removeLabel(${name}) failed: ${errMsg(e)}`));
      return false;
    }
  }

  /** Post a labeled work entry from an agent onto a ticket (the audit trail). Returns whether it posted. */
  async postWork(issueId: string, heading: string, body: string): Promise<boolean> {
    return this.comment(issueId, `**${heading}**\n\n${body}`);
  }

  async createTicket(title: string, body: string, stateName?: string, priority?: number): Promise<string | null> {
    if (!this.enabled) return null;
    try {
      const stateId = stateName && this.states ? this.states[stateName] : undefined;
      const r = await createTicket({ teamId: this.config.linearTeamId, title, body, stateId, priority });
      return r.id;
    } catch (e) {
      this.gaps.push(gap('coordinator', `createTicket failed: ${errMsg(e)}`));
      return null;
    }
  }

  /**
   * Idempotent per-contact ticket: reuse the linear_issue_id stored on the contact if present,
   * otherwise create the ticket and persist its id+url back onto the contact. This is what stops a
   * retry/overlap from double-creating a prospect's ticket (tickets are created at qualify time).
   */
  async createOrGetTicketForContact(contactUuid: string, title: string, body: string, stateName?: string, priority?: number): Promise<string | null> {
    if (!this.enabled) return null;
    try {
      const existing = await getContactTicketId(contactUuid);
      if (existing?.linearIssueId) {
        // Reused ticket: a prior cycle may have left it in a terminal bucket (Trash/Canceled/Held) carrying
        // a hold reason label. Strip the hold labels so a RE-SOURCED contact doesn't re-enter the board
        // with a stale 'hallucination'/'pm-hold'/etc. tag — the caller re-advances it through the lifecycle.
        await this.clearHoldLabels(existing.linearIssueId);
        // Re-assert the tier-derived priority so a reused ticket self-heals if the lead's tier changed.
        if (priority != null) {
          try {
            await setIssuePriority(existing.linearIssueId, priority);
          } catch (e) {
            this.gaps.push(gap('coordinator', `setIssuePriority (reuse) failed: ${errMsg(e)}`));
          }
        }
        return existing.linearIssueId;
      }
    } catch (e) {
      this.gaps.push(gap('coordinator', `getContactTicketId failed: ${errMsg(e)}`));
    }
    try {
      const stateId = stateName && this.states ? this.states[stateName] : undefined;
      const r = await createTicket({ teamId: this.config.linearTeamId, title, body, stateId, priority });
      try {
        await setContactTicketId(contactUuid, r.id, r.url);
      } catch (e) {
        this.gaps.push(gap('coordinator', `setContactTicketId failed: ${errMsg(e)}`));
      }
      return r.id;
    } catch (e) {
      this.gaps.push(gap('coordinator', `createOrGetTicketForContact failed: ${errMsg(e)}`));
      return null;
    }
  }

  /**
   * Idempotent-by-title ticket: reuse an existing same-title issue on the team instead of
   * creating a duplicate. Used for the dated Morning Brief ticket so a retry doesn't double-post.
   */
  async ensureTitledTicket(title: string, body: string, stateName?: string): Promise<string | null> {
    if (!this.enabled) return null;
    try {
      const existing = await findIssueByTitle(this.config.linearTeamId, title);
      if (existing) {
        // Same-day re-run: refresh the body so the ticket shows THIS run's brief, and make sure it
        // sits in the right column (e.g. move a legacy brief ticket into the Daily Brief state).
        try {
          await updateIssueBody(existing.id, body);
          if (stateName) await this.transition(existing.id, stateName);
        } catch (e) {
          this.gaps.push(gap('coordinator', `brief refresh failed: ${errMsg(e)}`));
        }
        return existing.id;
      }
    } catch (e) {
      this.gaps.push(gap('coordinator', `findIssueByTitle failed: ${errMsg(e)}`));
    }
    return this.createTicket(title, body, stateName);
  }

  /**
   * Terminal hold for a card the pipeline can't advance: post the reason
   * comment, apply the category's reason LABEL, then MOVE it out of its WIP column into the terminal
   * bucket ('Trash' or 'Canceled'). This is what keeps Qualified/Drafting/QA/PM Review from accumulating
   * stranded cards. Best-effort + ordered comment→label→move so the "why" is on the card even if the move
   * fails. Pipeline-reject cards carry no prior labels, so replacing the label set with the single reason
   * label is safe (operator approve/hold labels are applied later, in the approvals path). */
  async holdTicket(issueId: string, category: HoldCategory, heading: string, body: string): Promise<void> {
    if (!this.enabled) return;
    const route = HOLD_ROUTING[category];
    await this.postWork(issueId, heading, body);
    const labelId = this.labels[route.label];
    if (labelId) await this.setLabels(issueId, [labelId]);
    await this.transition(issueId, route.state);
  }

  /** Remove only the pipeline-reject reason labels (HOLD_LABELS) from an issue, preserving any others.
   *  Used when a held ticket is reused for a re-sourced contact, so it doesn't revive with a stale tag.
   *  Best-effort; a fetch/no-id miss is a no-op. */
  async clearHoldLabels(issueId: string): Promise<void> {
    if (!this.enabled) return;
    const holdIds = new Set(HOLD_LABELS.map((l) => this.labels[l.name]).filter(Boolean));
    if (holdIds.size === 0) return;
    try {
      const current = await getIssueLabelIds(issueId);
      const keep = current.filter((l) => !holdIds.has(l.id)).map((l) => l.id);
      if (keep.length !== current.length) await this.setLabels(issueId, keep);
    } catch (e) {
      this.gaps.push(gap('coordinator', `clearHoldLabels failed: ${errMsg(e)}`));
    }
  }

  /**
   * Is this issue still in a LIVE lifecycle state (not Trash/Canceled/Done)? For the one-ticket-per-company
   * (GTM_ACCOUNT_TICKETS) attach path: findActiveAccountTicket's "active" signal is contacts.status only,
   * which sweepStaleWip/holdTicket can leave stale — a card moved to Canceled never gets its contact's status
   * written back (holdTicket is a Linear-only write), so a status-only match can point at a DEAD card. Degrades
   * to `true` (trust the DB signal) when Linear is disabled or the read fails — a liveness check that can't
   * run must never be the reason a group silently loses its attach target.
   */
  async isIssueLive(issueId: string): Promise<boolean> {
    if (!this.enabled) return true;
    try {
      const state = await getIssueState(issueId);
      return state === null || REQUEST_LIFECYCLE_STATES.includes(state); // missing state → don't block on it
    } catch (e) {
      this.gaps.push(gap('coordinator', `isIssueLive check failed: ${errMsg(e)}`));
      return true;
    }
  }

  /**
   * Sweep cards stranded in the pre-operator WIP columns (Sourced/Qualified/Drafting/QA) whose last update
   * predates `staleBeforeIso` into 'Canceled' with a 'stale-trigger' label — so a lead that qualifies but
   * never gets picked up doesn't pile up across runs. Runs at run start, before this
   * run adds work, so it never touches the current run's fresh cards. Best-effort; returns the count swept.
   *
   * 'PM Review' is deliberately EXCLUDED: it's an operator-decidable state, and a comment-only approve/hold
   * gesture does NOT bump Linear's issue.updatedAt — so sweeping by updatedAt could silently discard a late
   * operator decision before the approvals reader sees it. (Genuine PM holds already leave PM Review the same
   * run via holdTicket, so it doesn't accumulate.) 'Sourced' IS included so a card whose create→Qualify
   * transition failed doesn't strand there forever. */
  async sweepStaleWip(staleBeforeIso?: string, reviewBeforeIso?: string): Promise<number> {
    if (!this.enabled) return 0;
    // Two column-groups, each with its OWN grace: the pre-operator WIP (tight) and the operator review backlog
    // (longer — the lead is real + drafted, just not yet decided). 'PM Review' is in NEITHER: a comment-only
    // approve gesture there doesn't bump updatedAt, so sweeping it could discard a late decision. 'Ready for
    // Review' IS safe at a generous grace — the approvals reader scans it every run, so a card still sitting
    // there past the grace has no unprocessed gesture (it would have moved out otherwise).
    const groups: Array<{ states: string[]; before: string; note: string }> = [];
    if (staleBeforeIso) groups.push({ states: ['Sourced', 'Qualified', 'Drafting', 'QA'], before: staleBeforeIso, note: 'stale WIP' });
    if (reviewBeforeIso) groups.push({ states: ['Ready for Review'], before: reviewBeforeIso, note: 'stale review backlog' });
    let swept = 0;
    try {
      for (const g of groups) {
        const issues = await listIssuesInStates(this.config.linearTeamId, g.states);
        for (const it of issues) {
          if (it.updatedAt >= g.before) continue; // touched within the window — leave it
          await this.holdTicket(
            it.id,
            'stale-trigger',
            `PM — swept (${g.note})`,
            `Untouched in '${it.stateName}' since ${it.updatedAt.slice(0, 10)} — moved to Canceled so the board stays clean. Re-source / drag back if still relevant.`,
          );
          swept++;
        }
      }
    } catch (e) {
      this.gaps.push(gap('coordinator', `stale sweep failed: ${errMsg(e)}`));
    }
    if (swept) process.stderr.write(`  🧹 swept ${swept} stale ticket(s) → Canceled\n`);
    return swept;
  }

  /**
   * Surface STALLED follow-ups (a touch staged with no detected send past the 48h grace).
   * For each stalled card: bump Urgent + add `awaiting-send` so it floats to the top of In Sequence — the
   * only window into a clock that can't start until the operator sends. Idempotent (setPriority/addLabel
   * no-op when already applied) + best-effort + isolated (a Linear miss is a gap, never throws). The caller
   * owns the COUNT (for the brief line); this just applies the board treatment. Returns cards surfaced. */
  async sweepAwaitingSend(stalls: { linearIssueId: string | null }[]): Promise<number> {
    if (!this.enabled) return 0;
    let surfaced = 0;
    for (const s of stalls) {
      if (!s.linearIssueId) continue;
      await this.setPriority(s.linearIssueId, 1); // Urgent — floats to the top (the action zone)
      const ok = await this.addLabel(s.linearIssueId, 'awaiting-send');
      if (ok) surfaced++;
    }
    if (surfaced) process.stderr.write(`  ⏰ ${surfaced} follow-up(s) awaiting your send (staged, no send past the grace)\n`);
    return surfaced;
  }

  /**
   * Surface a HELD follow-up on its In Sequence card: add `follow-up-held` and — ONLY when that label was
   * freshly added — post ONE comment naming the hold reason. A due follow-up that HOLDS every night (QA flag,
   * draft/QA failure, thread/recipient gap, cap) is otherwise invisible: it produces only a run-summary `gaps[]`
   * line while the card sits looking healthy and the touch silently retries. The label's PRESENCE is the
   * idempotency latch (no DB state): a check-then-add — if the label is already on the issue, the comment is
   * skipped, so a chronic hold never re-posts run after run. Cleared on a successful stage (postFollowupToBoard)
   * or on campaign stop, mirroring how `awaiting-send`/`follow-up-due` are cleared. Best-effort + isolated: a
   * Linear miss is a gap, never a throw — the caller HOLDS regardless. Returns whether a NEW comment was posted. */
  async surfaceHold(issueId: string, reason: string): Promise<boolean> {
    if (!this.enabled) return false;
    const id = this.labels['follow-up-held'];
    if (!id) return false;
    try {
      const current = await getIssueLabelIds(issueId);
      if (current.some((l) => l.id === id)) return false; // already latched — the comment posted on a prior run
      const added = await this.setLabels(issueId, [...new Set([...current.map((l) => l.id), id])]);
      if (!added) return false;
      await this.postWork(issueId, 'PM — Follow-up held ⏸', `${reason}\n\nHeld — retries next run.`);
      return true;
    } catch (e) {
      this.gaps.push(gap('coordinator', `surfaceHold failed: ${errMsg(e)}`));
      return false;
    }
  }

  /** Clear the `follow-up-held` flag once the hold resolves — a successful stage of the campaign's follow-up
   *  (postFollowupToBoard) or a campaign stop (reply/bounce/manual hold). Mirrors the `awaiting-send`/
   *  `follow-up-due` clears; best-effort no-op when the label is absent/off. */
  async clearHold(issueId: string): Promise<boolean> {
    return this.removeLabel(issueId, 'follow-up-held');
  }

  /**
   * Surface an exhausted-and-elapsed sequence on its In Sequence card: post the PM's 3-options
   * comment, add `needs-disposition` + Urgent so it floats to the TOP (an action you owe, exactly like a due
   * follow-up), and drop the now-stale `follow-up-due`/`awaiting-send` flags (the touch is spent, not merely due).
   * The card STAYS in In Sequence — the decision happens there; the Timeout column is only reached later,
   * on a `disp-timeout` resolution. The DB flip to 'needs_disposition' (the idempotency barrier)
   * is the CALLER's job, done BEFORE this, so a Linear miss here is a pure board gap — never a re-posted comment.
   * Best-effort + isolated. Returns whether the card was surfaced (the `needs-disposition` label took).
   */
  async surfaceDisposition(issueId: string, heading: string, body: string): Promise<boolean> {
    if (!this.enabled) return false;
    await this.postWork(issueId, heading, body);
    await this.setPriority(issueId, 1); // Urgent — top of In Sequence (the action zone)
    await this.removeLabel(issueId, 'follow-up-due'); // the touch is spent, no longer "due"
    await this.removeLabel(issueId, 'awaiting-send'); // it was sent; the stall flag (if any) no longer applies
    // A FRESH disposition cycle starts clean: wipe any disp-* label left over from a PRIOR cycle (this card
    // timed-out → re-engaged → exhausted again) so a stale answer can't replay as this cycle's decision.
    // Any disp-* label the gesture pass later sees was therefore added for THIS cycle.
    for (const l of DISPOSITION_GESTURE_LABELS) await this.removeLabel(issueId, l);
    return this.addLabel(issueId, 'needs-disposition');
  }

  async transition(issueId: string, stateName: string): Promise<void> {
    if (!this.enabled || !this.states) return;
    const stateId = this.states[stateName];
    if (!stateId) {
      // States are loaded but this name is missing (a renamed/misconfigured board) — surface it as a gap
      // instead of silently leaving the card where it is (which would re-create the stranding this avoids).
      this.gaps.push(gap('coordinator', `transition skipped — no workflow state named '${stateName}' on the team`));
      return;
    }
    try {
      await transitionTicket(issueId, stateId);
    } catch (e) {
      this.gaps.push(gap('coordinator', `transition failed: ${errMsg(e)}`));
    }
  }

  async comment(issueId: string, body: string): Promise<boolean> {
    if (!this.enabled) return false;
    try {
      await addComment(issueId, body);
      return true;
    } catch (e) {
      this.gaps.push(gap('coordinator', `comment failed: ${errMsg(e)}`));
      return false;
    }
  }

  /** Overwrite an issue's title (e.g. un-mask a ticket title once its primary contact's real name is
   *  revealed). Best-effort; returns whether it wrote. */
  async updateTicketTitle(issueId: string, title: string): Promise<boolean> {
    if (!this.enabled) return false;
    try {
      await updateIssueTitle(issueId, title);
      return true;
    } catch (e) {
      this.gaps.push(gap('coordinator', `updateTicketTitle failed: ${errMsg(e)}`));
      return false;
    }
  }

  /** Recent comments on a single issue — e.g. for a re-run guard (has this ticket already been told about
   *  something?). Degrades to [] when Linear is off or the read fails. */
  async getComments(issueId: string): Promise<IssueCommentRef[]> {
    if (!this.enabled) return [];
    try {
      return this.operatorComments({ comments: await getIssueComments(issueId) }).comments;
    } catch (e) {
      this.gaps.push(gap('coordinator', `getComments failed: ${errMsg(e)}`));
      return [];
    }
  }
}
