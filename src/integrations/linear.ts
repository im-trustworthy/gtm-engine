// Linear integration — GraphQL.
//
// Linear is the work queue + ticket lifecycle + the operator's intake + brief-delivery channel.
// The PM creates one ticket per qualified prospect and transitions it
// Sourced → Qualified → Drafting → QA → Ready for Review, and posts the Morning Brief as a
// comment. (Default Linear states are used until the PM's workflow states are created by
// ensureWorkflowStates.)
//
// SAFETY: read/write to Linear only; nothing here sends outreach.

import { resilientFetch } from './http';

const LINEAR_GQL = 'https://api.linear.app/graphql';

function linearKey(): string {
  const k = process.env.LINEAR_API_KEY;
  if (!k) throw new Error('LINEAR_API_KEY not set (required for live coordination)');
  return k;
}

// One GraphQL endpoint serves both queries (reads) and mutations (ticket create/transition). Since a
// mutation may have run before a 5xx/timeout reaches us, retry at-most-once (429 only) — never re-issue a
// mutation that could double-create a ticket. (429 is pre-processing, safe.) Adds a 30s no-hang timeout.
async function gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  let res: Response;
  try {
    res = await resilientFetch(
      LINEAR_GQL,
      { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: linearKey() }, body: JSON.stringify({ query, variables }) },
      { label: 'Linear GraphQL', timeoutMs: 30_000, mode: 'at-most-once' },
    );
  } catch (e) {
    throw new Error(`Linear GraphQL request failed/timed out: ${e instanceof Error ? e.message : String(e)}`);
  }
  const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
  if (!res.ok || json.errors) {
    throw new Error(`Linear GraphQL: ${json.errors?.map((e) => e.message).join('; ') ?? res.status}`);
  }
  return json.data as T;
}

/** The Linear user the engine's API key acts as. Its own edits to tickets are attributed to it. */
export async function getViewer(): Promise<{ id: string; email: string | null }> {
  const data = await gql<{ viewer: { id: string; email?: string | null } }>(`query { viewer { id email } }`, {});
  return { id: data.viewer.id, email: data.viewer.email ?? null };
}

type HistoryUser = { id?: string | null; email?: string | null } | null | undefined;
const historyPerson = (u: HistoryUser): { id: string | null; email: string | null } | null =>
  u && (u.id || u.email) ? { id: u.id ?? null, email: u.email ?? null } : null;

/**
 * Who created an issue, its current labels, and the history entries that matter for attribution: label
 * additions, column moves and title or description changes, each with the user who made it (src/orchestrator/attribution.ts
 * judges them). Linear pages history newest first; this reads up to `maxEntries` and sets `complete: false`
 * when there is more. Throws when the issue cannot be read.
 */
export async function getIssueAttribution(
  issueId: string,
  maxEntries = 250,
): Promise<{
  creator: { id: string | null; email: string | null } | null;
  labels: Array<{ id: string; name: string }>;
  history: Array<{
    createdAt: string;
    updatedAt: string;
    actor: { id: string | null; email: string | null } | null;
    addedLabelIds: string[];
    updatedDescription: boolean;
    descriptionEditors: Array<{ id: string | null; email: string | null }>;
    titleChanged: boolean;
    toStateName: string | null;
  }>;
  complete: boolean;
}> {
  type Page = {
    issue: {
      creator?: HistoryUser;
      labels: { nodes: Array<{ id: string; name: string }> };
      history: {
        nodes: Array<{
          createdAt: string;
          updatedAt?: string | null;
          actor?: HistoryUser;
          addedLabelIds?: string[] | null;
          updatedDescription?: boolean | null;
          descriptionUpdatedBy?: Array<{ id?: string | null; email?: string | null }> | null;
          fromTitle?: string | null;
          toTitle?: string | null;
          toState?: { name?: string | null } | null;
        }>;
        pageInfo: { hasNextPage: boolean; endCursor?: string | null };
      };
    } | null;
  };
  const history: Awaited<ReturnType<typeof getIssueAttribution>>['history'] = [];
  let creator: ReturnType<typeof historyPerson> = null;
  let labels: Array<{ id: string; name: string }> = [];
  let after: string | null = null;
  let complete = false;
  while (history.length < maxEntries) {
    const data: Page = await gql<Page>(
      `query($id: String!, $after: String) {
         issue(id: $id) {
           creator { id email }
           labels { nodes { id name } }
           history(first: 50, after: $after) {
             nodes { createdAt updatedAt actor { id email } addedLabelIds updatedDescription descriptionUpdatedBy { id email } fromTitle toTitle toState { name } }
             pageInfo { hasNextPage endCursor }
           }
         }
       }`,
      { id: issueId, after },
    );
    if (!data.issue) throw new Error(`Linear issue ${issueId} not found`);
    creator = historyPerson(data.issue.creator);
    labels = data.issue.labels.nodes;
    for (const n of data.issue.history.nodes) {
      history.push({
        createdAt: n.createdAt,
        updatedAt: n.updatedAt ?? n.createdAt,
        actor: historyPerson(n.actor),
        addedLabelIds: n.addedLabelIds ?? [],
        updatedDescription: Boolean(n.updatedDescription),
        descriptionEditors: (n.descriptionUpdatedBy ?? []).map((u) => historyPerson(u)).filter((p): p is { id: string | null; email: string | null } => p !== null),
        titleChanged: n.fromTitle != null || n.toTitle != null,
        toStateName: n.toState?.name ?? null,
      });
    }
    const { hasNextPage, endCursor } = data.issue.history.pageInfo;
    if (!hasNextPage || !endCursor) {
      complete = true;
      break;
    }
    after = endCursor;
  }
  return { creator, labels, history, complete };
}

export interface IntakeTicket {
  id: string;
  title: string;
  body: string;
}

/** Pull recent intake tickets (e.g. pasted meeting notes / ad-hoc requests) by label. */
export async function listIntakeTickets(teamId: string, label = 'intake'): Promise<IntakeTicket[]> {
  const data = await gql<{ issues: { nodes: Array<{ id: string; title: string; description?: string }> } }>(
    `query($teamId: ID!, $label: String!) {
       issues(filter: { team: { id: { eq: $teamId } }, labels: { name: { eq: $label } } }, first: 20) {
         nodes { id title description }
       }
     }`,
    { teamId, label },
  );
  return data.issues.nodes.map((n) => ({ id: n.id, title: n.title, body: n.description ?? '' }));
}

export async function createTicket(input: { teamId: string; title: string; body: string; stateId?: string; priority?: number }): Promise<{ id: string; identifier: string; url: string }> {
  const data = await gql<{ issueCreate: { issue: { id: string; identifier: string; url: string } } }>(
    `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { issue { id identifier url } } }`,
    {
      input: {
        teamId: input.teamId,
        title: input.title,
        description: input.body,
        ...(input.stateId ? { stateId: input.stateId } : {}),
        // Linear priority encoding: 0 = None, 1 = Urgent … 4 = Low (mirrors TeamIssueSignal.priority).
        ...(input.priority != null ? { priority: input.priority } : {}),
      },
    },
  );
  return data.issueCreate.issue;
}

/** Set an issue's native priority (0 = None, 1 = Urgent … 4 = Low) — used to RE-ASSERT a reused ticket's
 *  priority so it self-heals if the lead's tier changed since the ticket was first created. */
export async function setIssuePriority(issueId: string, priority: number): Promise<void> {
  await gql(`mutation($id: String!, $priority: Int!) { issueUpdate(id: $id, input: { priority: $priority }) { success } }`, {
    id: issueId,
    priority,
  });
}

/**
 * Find the first issue on a team with an exact title (idempotency anchor for the dated Morning
 * Brief ticket — a retry reuses the same ticket instead of creating a duplicate).
 */
export async function findIssueByTitle(teamId: string, title: string): Promise<{ id: string; url: string } | null> {
  const data = await gql<{ issues: { nodes: Array<{ id: string; url: string }> } }>(
    `query($teamId: ID!, $title: String!) {
       issues(filter: { team: { id: { eq: $teamId } }, title: { eq: $title } }, first: 1) {
         nodes { id url }
       }
     }`,
    { teamId, title },
  );
  return data.issues.nodes[0] ?? null;
}

export async function transitionTicket(issueId: string, stateId: string): Promise<void> {
  await gql(`mutation($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }`, {
    id: issueId,
    stateId,
  });
}

/** Replace an issue's description (refreshes the dated Morning Brief ticket on a same-day re-run). */
export async function updateIssueBody(issueId: string, body: string): Promise<void> {
  await gql(`mutation($id: String!, $body: String!) { issueUpdate(id: $id, input: { description: $body }) { success } }`, {
    id: issueId,
    body,
  });
}

/** Replace an issue's title (un-masks a ticket title once its primary contact's real name is
 *  revealed). Rebuilt from lead data by the caller; this is a plain overwrite. */
export async function updateIssueTitle(issueId: string, title: string): Promise<void> {
  await gql(`mutation($id: String!, $title: String!) { issueUpdate(id: $id, input: { title: $title }) { success } }`, {
    id: issueId,
    title,
  });
}

/** Resolve a team's workflow states (name → id) so the PM can transition by name. */
export async function getWorkflowStates(teamId: string): Promise<Record<string, string>> {
  const data = await gql<{ workflowStates: { nodes: Array<{ id: string; name: string }> } }>(
    `query($teamId: ID!) { workflowStates(filter: { team: { id: { eq: $teamId } } }) { nodes { id name } } }`,
    { teamId },
  );
  const map: Record<string, string> = {};
  for (const n of data.workflowStates.nodes) map[n.name] = n.id;
  return map;
}

export interface WorkflowStateSpec {
  name: string;
  type: 'backlog' | 'unstarted' | 'started' | 'completed' | 'canceled';
  color: string; // hex
}

async function createWorkflowState(teamId: string, spec: WorkflowStateSpec): Promise<{ id: string; name: string }> {
  const data = await gql<{ workflowStateCreate: { workflowState: { id: string; name: string } } }>(
    `mutation($input: WorkflowStateCreateInput!) { workflowStateCreate(input: $input) { workflowState { id name } } }`,
    { input: { teamId, name: spec.name, type: spec.type, color: spec.color } },
  );
  return data.workflowStateCreate.workflowState;
}

/**
 * Ensure each desired workflow state exists on the team (idempotent — creates only what's
 * missing). Returns the full name → id map afterward. Used by the PM to set up the prospect ticket lifecycle.
 */
export async function ensureWorkflowStates(teamId: string, specs: WorkflowStateSpec[]): Promise<Record<string, string>> {
  const existing = await getWorkflowStates(teamId);
  const created: string[] = [];
  for (const spec of specs) {
    if (!existing[spec.name]) {
      const ws = await createWorkflowState(teamId, spec);
      existing[ws.name] = ws.id;
      created.push(ws.name);
    }
  }
  if (created.length) process.stderr.write(`  ＋ Linear: created states [${created.join(', ')}]\n`);
  return existing;
}

/** Lean listing for the stale-WIP sweep: issues in the given states with just id/title/state/updatedAt
 *  (no comments/labels — keeps the sweep cheap). Paginated, same safety cap as the signals query. */
export async function listIssuesInStates(
  teamId: string,
  stateNames: string[],
): Promise<Array<{ id: string; title: string; stateName: string; updatedAt: string }>> {
  const out: Array<{ id: string; title: string; stateName: string; updatedAt: string }> = [];
  let after: string | null = null;
  const MAX_PAGES = 40;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data: {
      issues: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: Array<{ id: string; title: string; updatedAt: string; state?: { name: string } }>;
      };
    } = await gql(
      `query($teamId: ID!, $states: [String!], $after: String) {
         issues(filter: { team: { id: { eq: $teamId } }, state: { name: { in: $states } } }, first: 50, after: $after) {
           pageInfo { hasNextPage endCursor }
           nodes { id title updatedAt state { name } }
         }
       }`,
      { teamId, states: stateNames, after },
    );
    for (const n of data.issues.nodes) out.push({ id: n.id, title: n.title, stateName: n.state?.name ?? '', updatedAt: n.updatedAt });
    if (!data.issues.pageInfo.hasNextPage) break;
    after = data.issues.pageInfo.endCursor;
  }
  return out;
}

/** Current labels {id,name} on a single issue — used to strip only the hold reason labels on ticket reuse
 *  (setIssueLabels REPLACES, so the caller needs the current set to preserve non-hold labels). */
export async function getIssueLabelIds(issueId: string): Promise<Array<{ id: string; name: string }>> {
  const data = await gql<{ issue: { labels: { nodes: Array<{ id: string; name: string }> } } | null }>(
    `query($id: String!) { issue(id: $id) { labels { nodes { id name } } } }`,
    { id: issueId },
  );
  return data.issue?.labels.nodes ?? [];
}

/** Current workflow state NAME of a single issue, or null if the issue can't be found (deleted/bad id) —
 *  used by the account-ticket attach path (GTM_ACCOUNT_TICKETS) to confirm a DB-matched "active" ticket is
 *  still actually on the board: sweepStaleWip/holdTicket move a card to Trash/Canceled without ever touching
 *  contacts.status, so the status signal alone can go stale. */
export async function getIssueState(issueId: string): Promise<string | null> {
  const data = await gql<{ issue: { state: { name: string } } | null }>(`query($id: String!) { issue(id: $id) { state { name } } }`, { id: issueId });
  return data.issue?.state.name ?? null;
}

/** Recent comments {body,createdAt,userName} on a single issue, oldest-first as Linear returns them —
 *  used as a re-run guard (does this ticket already carry an 'emails revealed' post?).
 *  Same `first: 30` window as listTeamIssuesWithSignals/listLabeledIssues (prospect tickets accrue only a
 *  handful; see those functions' KNOWN LIMITATION note on the oldest-30 cap). */
export async function getIssueComments(issueId: string): Promise<IssueCommentRef[]> {
  const data = await gql<{ issue: { comments: { nodes: Array<{ body: string; createdAt: string; user?: { id?: string; name?: string; email?: string | null } }> } } | null }>(
    `query($id: String!) { issue(id: $id) { comments(first: 30) { nodes { body createdAt user { id name email } } } } }`,
    { id: issueId },
  );
  return (data.issue?.comments.nodes ?? []).map((c) => commentRef(c));
}

// APPEND-ONLY by design: this integration intentionally exposes NO comment-delete or comment-edit
// mutation. Linear threads are the operator's audit trail — the agents only ADD comments, move cards,
// and set labels; the operator's in-line request comment is information to act on, never to remove.
// Do NOT add a `commentDelete`/`commentUpdate` wrapper here.
/** Deliver the Morning Brief as a comment on a ticket (the operator's channel). */
export async function addComment(issueId: string, body: string): Promise<void> {
  await gql(`mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`, {
    input: { issueId, body },
  });
}

// ── Approval-signal reading (interaction layer) ──
// The operator approves/holds a prospect via THREE gestures (any of them): move the ticket to the
// 'Approved'/'Held' state, add the `approved`/`hold` label, or comment "approve"/"hold". The reader
// needs each issue's current state, labels, AND recent comments to detect + normalize any of these.

export interface IssueLabelRef {
  id: string;
  name: string;
}
export interface IssueCommentRef {
  body: string;
  createdAt: string;
  userName: string | null;
  /** The author's Linear user id; null for a comment with no user (an integration or bot). */
  userId?: string | null;
  /** The author's email as Linear reports it; null when Linear withholds it. */
  userEmail?: string | null;
}

/** Map a raw Linear comment node to an IssueCommentRef. The author id and email are what the operator
 *  allowlist (GTM_OPERATOR_LINEAR_USERS) matches on; the display name is kept for logs only, because any
 *  user can change their own name. */
function commentRef(c: { body: string; createdAt: string; user?: { id?: string; name?: string; email?: string | null } }): IssueCommentRef {
  return { body: c.body, createdAt: c.createdAt, userName: c.user?.name ?? null, userId: c.user?.id ?? null, userEmail: c.user?.email ?? null };
}
export interface TeamIssueSignal {
  id: string;
  identifier: string;
  title: string;
  stateName: string;
  stateType: string;
  labels: IssueLabelRef[];
  comments: IssueCommentRef[];
  /** Set by the Coordinator under GTM_OPERATOR_LINEAR_USERS: lowercased names of operator labels on this issue
   *  that no listed operator added. Readers skip them (gestureLabelNames); `labels` itself is left whole. */
  unattributedLabels?: string[];
  /** Set by the Coordinator under GTM_OPERATOR_LINEAR_USERS on a card in the Approved column: whether a listed
   *  operator (or the engine, mirroring an operator's decision) moved it there, and why not. */
  approvedMove?: { attributed: boolean; reason?: string };
}

/**
 * List a team's issues (scoped to the states that can carry an operator decision) with the fields
 * needed to detect approve/hold gestures. PAGINATES so every decidable ticket is scanned regardless
 * of board size, and bounds the comment window per issue (keeps the request under Linear's
 * query-complexity budget). Comments are sorted newest-first by the caller, so a fixed window of the
 * most recent comments is all that's needed — prospect tickets accrue only a handful.
 */
export async function listTeamIssuesWithSignals(teamId: string, stateNames: string[]): Promise<TeamIssueSignal[]> {
  const out: TeamIssueSignal[] = [];
  let after: string | null = null;
  const MAX_PAGES = 40; // safety cap (40 × 50 = 2000 issues) so a misconfig never loops forever
  for (let page = 0; page < MAX_PAGES; page++) {
    const data: {
      issues: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: Array<{
          id: string;
          identifier: string;
          title: string;
          state?: { name: string; type: string };
          labels: { nodes: Array<{ id: string; name: string }> };
          comments: { nodes: Array<{ body: string; createdAt: string; user?: { id?: string; name?: string; email?: string | null } }> };
        }>;
      };
    } = await gql(
      `query($teamId: ID!, $states: [String!], $after: String) {
         issues(
           filter: { team: { id: { eq: $teamId } }, state: { name: { in: $states } } }
           first: 50
           after: $after
         ) {
           pageInfo { hasNextPage endCursor }
           nodes {
             id identifier title
             state { name type }
             labels { nodes { id name } }
             comments(first: 30) { nodes { body createdAt user { id name email } } }
           }
         }
       }`,
      { teamId, states: stateNames, after },
    );
    for (const n of data.issues.nodes) {
      out.push({
        id: n.id,
        identifier: n.identifier,
        title: n.title,
        stateName: n.state?.name ?? '',
        stateType: n.state?.type ?? '',
        labels: n.labels.nodes.map((l) => ({ id: l.id, name: l.name })),
        comments: n.comments.nodes.map((c) => commentRef(c)),
      });
    }
    if (!data.issues.pageInfo.hasNextPage || !data.issues.pageInfo.endCursor) break;
    after = data.issues.pageInfo.endCursor;
  }
  return out;
}

export interface LabelSpec {
  name: string;
  color: string; // hex
}

/** Ensure team issue labels exist (idempotent — creates only what's missing). Returns name → id. */
export async function ensureLabels(teamId: string, specs: LabelSpec[]): Promise<Record<string, string>> {
  const data = await gql<{ issueLabels: { nodes: Array<{ id: string; name: string }> } }>(
    `query($teamId: ID!) { issueLabels(filter: { team: { id: { eq: $teamId } } }, first: 250) { nodes { id name } } }`,
    { teamId },
  );
  const map: Record<string, string> = {};
  for (const n of data.issueLabels.nodes) map[n.name] = n.id;
  const created: string[] = [];
  for (const spec of specs) {
    if (!map[spec.name]) {
      const c = await gql<{ issueLabelCreate: { issueLabel: { id: string; name: string } } }>(
        `mutation($input: IssueLabelCreateInput!) { issueLabelCreate(input: $input) { issueLabel { id name } } }`,
        { input: { teamId, name: spec.name, color: spec.color } },
      );
      map[c.issueLabelCreate.issueLabel.name] = c.issueLabelCreate.issueLabel.id;
      created.push(spec.name);
    }
  }
  if (created.length) process.stderr.write(`  ＋ Linear: created labels [${created.join(', ')}]\n`);
  return map;
}

/** Set an issue's full label set (to ADD a label, pass the union of current + new label ids). */
export async function setIssueLabels(issueId: string, labelIds: string[]): Promise<void> {
  await gql(`mutation($id: String!, $labelIds: [String!]) { issueUpdate(id: $id, input: { labelIds: $labelIds }) { success } }`, {
    id: issueId,
    labelIds,
  });
}

export interface LabeledIssue {
  id: string;
  identifier: string;
  title: string;
  body: string;
  stateName: string;
  /** Linear priority: 0 = No priority, 1 = Urgent, 2 = High, 3 = Medium, 4 = Low. */
  priority: number;
  labels: IssueLabelRef[];
  /** Recent comments (newest-last as Linear returns them) — the operator's ask often lives in a comment, not
   *  the description (e.g. the mistake-coaching note dropped alongside a reject-reason label). */
  comments: IssueCommentRef[];
  /** Optional — only populated by listIssuesInState (GTM_PM_REVIEW_QUEUE's implicit-triage grace check).
   *  listLabeledIssues doesn't fetch it (no caller needs it), so it's optional rather than forcing every
   *  existing LabeledIssue literal (across the test suite) to carry a value it never uses. */
  updatedAt?: string;
  /** How many comments Linear returned before the coordinator dropped any from authors outside
   *  GTM_OPERATOR_LINEAR_USERS. The PM Review queue's truncation guard reads this, because the filtered
   *  `comments` array can be shorter than the page Linear actually returned. Unset when nothing was dropped. */
  fetchedCommentCount?: number;
}

/** List a team's issues carrying a given label, with body + state + priority + labels + recent comments (the
 *  interaction-layer requests lane reads the `request` lane this way and works it by priority). */
export async function listLabeledIssues(teamId: string, label: string, first = 50): Promise<LabeledIssue[]> {
  const data = await gql<{
    issues: {
      nodes: Array<{
        id: string;
        identifier: string;
        title: string;
        description?: string;
        priority?: number;
        state?: { name: string };
        labels: { nodes: Array<{ id: string; name: string }> };
        comments: { nodes: Array<{ body: string; createdAt: string; user?: { id?: string; name?: string; email?: string | null } }> };
      }>;
    };
  }>(
    `query($teamId: ID!, $label: String!, $first: Int!) {
       issues(filter: { team: { id: { eq: $teamId } }, labels: { name: { eq: $label } } }, first: $first) {
         nodes {
           id identifier title description priority
           state { name }
           labels { nodes { id name } }
           comments(first: 20) { nodes { body createdAt user { id name email } } }
         }
       }
     }`,
    { teamId, label, first },
  );
  return data.issues.nodes.map((n) => ({
    id: n.id,
    identifier: n.identifier,
    title: n.title,
    body: n.description ?? '',
    stateName: n.state?.name ?? '',
    priority: n.priority ?? 0,
    comments: n.comments.nodes.map((c) => commentRef(c)),
    labels: n.labels.nodes.map((l) => ({ id: l.id, name: l.name })),
  }));
}

/** List a team's issues sitting in a given STATE (not label) — the same LabeledIssue shape as
 *  listLabeledIssues (body + priority + labels + recent comments), plus `updatedAt`. Backs
 *  coordinator.listPmReviewCards (GTM_PM_REVIEW_QUEUE): the PM Review column is worked as a queue
 *  selected by COLUMN, not the `request` label, so it needs its own state-filtered query. Paginated,
 *  same safety cap as listTeamIssuesWithSignals.
 *
 *  KNOWN LIMITATION: `comments(first: 30)` returns the OLDEST 30 (Linear
 *  has no documented `last`/`orderBy` on a nested issue.comments connection to fetch the newest instead),
 *  so a card with ≥30 comments may be missing its true newest ones — every recency decision downstream
 *  (cardSignal in orchestrator/requests.ts) would then act on a stale view. Rather than guess at an
 *  unverified GraphQL argument that could not be exercised live, the caller (
 *  processPmReviewQueue) DEFERS instead: it skips any card whose comments array hits this same 30-count
 *  page size (PM_REVIEW_COMMENT_PAGE) as a possible-truncation signal, at zero cost (the recency latches
 *  make "retry next hour" free). Linear documents no reverse-pagination or orderBy argument for this
 *  field, so deferring is the safe choice. */
export async function listIssuesInState(teamId: string, stateName: string, first = 100): Promise<LabeledIssue[]> {
  const out: LabeledIssue[] = [];
  let after: string | null = null;
  const MAX_PAGES = 40; // safety cap (40 × 100 = 4000 issues) so a misconfig never loops forever
  for (let page = 0; page < MAX_PAGES; page++) {
    const data: {
      issues: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: Array<{
          id: string;
          identifier: string;
          title: string;
          description?: string;
          priority?: number;
          updatedAt: string;
          state?: { name: string };
          labels: { nodes: Array<{ id: string; name: string }> };
          comments: { nodes: Array<{ body: string; createdAt: string; user?: { id?: string; name?: string; email?: string | null } }> };
        }>;
      };
    } = await gql(
      `query($teamId: ID!, $state: String!, $first: Int!, $after: String) {
         issues(
           filter: { team: { id: { eq: $teamId } }, state: { name: { eq: $state } } }
           first: $first
           after: $after
         ) {
           pageInfo { hasNextPage endCursor }
           nodes {
             id identifier title description priority updatedAt
             state { name }
             labels { nodes { id name } }
             comments(first: 30) { nodes { body createdAt user { id name email } } }
           }
         }
       }`,
      { teamId, state: stateName, first, after },
    );
    for (const n of data.issues.nodes) {
      out.push({
        id: n.id,
        identifier: n.identifier,
        title: n.title,
        body: n.description ?? '',
        stateName: n.state?.name ?? '',
        priority: n.priority ?? 0,
        updatedAt: n.updatedAt,
        comments: n.comments.nodes.map((c) => commentRef(c)),
        labels: n.labels.nodes.map((l) => ({ id: l.id, name: l.name })),
      });
    }
    if (!data.issues.pageInfo.hasNextPage || !data.issues.pageInfo.endCursor) break;
    after = data.issues.pageInfo.endCursor;
  }
  return out;
}
