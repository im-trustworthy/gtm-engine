// The `run-now` label starts a run from Linear (src/webhook.ts). Linear sends an Issue webhook for every
// create and update, and the payload does not say which field changed, so a ticket that keeps the label
// would start a run on each unrelated edit. These pieces make one label start one run: when a run starts,
// the webhook latches the ticket and takes the label off. Later events on that ticket are ignored until one
// arrives without the label; adding the label again is then a new request.

import { getIssueLabelIds, setIssueLabels, getIssueAttribution } from '../integrations/linear';
import { labelAttribution, type AttributionVerdict, type IssueAttribution } from './attribution';

export interface RunNowMatch {
  isIssue: boolean;
  /** The ticket's id from `data.id`; empty when the payload has none. */
  issueId: string;
  names: string[];
  ids: string[];
  matched: boolean;
}

/** Inspect a Linear webhook payload for the run-now label, tolerant of both payload shapes Linear uses:
 *  hydrated `data.labels[].name` and id-only `data.labelIds[]` (matched against `labelId` when it is set).
 *  `labelName` is compared lower-cased. */
export function runNowMatch(payload: any, labelName: string, labelId: string): RunNowMatch {
  const isIssue = payload?.type === 'Issue';
  const data = payload?.data ?? {};
  const issueId = typeof data.id === 'string' ? data.id : '';
  const names = ((data.labels ?? []) as Array<{ name?: string }>).map((l) => (l?.name ?? '').toLowerCase()).filter(Boolean);
  const ids = ((data.labelIds ?? []) as string[]).filter(Boolean);
  const want = labelName.toLowerCase();
  const matched = isIssue && (names.includes(want) || (labelId !== '' && ids.includes(labelId)));
  return { isIssue, issueId, names, ids, matched };
}

/** Tickets whose run-now label has already started a run. In memory, so a restart forgets it; removing
 *  the label is what makes the guard last. Bounded: past `max` entries the oldest is dropped. */
export class RunNowLatch {
  private readonly held = new Set<string>();
  constructor(private readonly max = 1000) {}

  has(issueId: string): boolean {
    return this.held.has(issueId);
  }

  hold(issueId: string): void {
    this.held.delete(issueId);
    this.held.add(issueId);
    while (this.held.size > this.max) {
      const oldest = this.held.values().next().value as string;
      this.held.delete(oldest);
    }
  }

  release(issueId: string): void {
    this.held.delete(issueId);
  }
}

export type RunNowDecision = 'start' | 'ignore' | 'already-started';

/** What one Issue event means. An event that shows the ticket without the label releases its latch, so
 *  adding the label again starts a new run. A created or updated ticket carrying the label starts a run
 *  unless its latch is held. */
export function decideRunNow(m: RunNowMatch, action: string, latch: RunNowLatch): RunNowDecision {
  if (!m.isIssue) return 'ignore';
  if (!m.matched) {
    if (m.issueId) latch.release(m.issueId);
    return 'ignore';
  }
  if (action !== 'create' && action !== 'update') return 'ignore';
  if (m.issueId && latch.has(m.issueId)) return 'already-started';
  return 'start';
}

export interface LabelApi {
  getIssueLabelIds: (issueId: string) => Promise<Array<{ id: string; name: string }>>;
  setIssueLabels: (issueId: string, labelIds: string[]) => Promise<void>;
}

/** Take the run-now label off a ticket, keeping every other label. Matches by name (lower-cased) or by
 *  `labelId` when it is set. Returns 'absent' when the ticket no longer has it. Throws on a Linear error. */
export async function clearRunNowLabel(
  issueId: string,
  labelName: string,
  labelId: string,
  api: LabelApi = { getIssueLabelIds, setIssueLabels },
): Promise<'removed' | 'absent'> {
  const want = labelName.toLowerCase();
  const current = await api.getIssueLabelIds(issueId);
  const keep = current.filter((l) => l.name.toLowerCase() !== want && (labelId === '' || l.id !== labelId));
  if (keep.length === current.length) return 'absent';
  await api.setIssueLabels(issueId, keep.map((l) => l.id));
  return 'removed';
}

/**
 * Under GTM_OPERATOR_LINEAR_USERS: whether a listed operator added the run-now label. A Linear Issue webhook
 * does not name who made the change, so this reads the ticket's history. On an update event the label must
 * have been added by a history entry; on a create event it can be the creator's. Fails closed: a history
 * that cannot be read refuses the run. With no list, every label is accepted.
 */
export async function runNowAttribution(
  issueId: string,
  action: string,
  labelName: string,
  labelId: string,
  operators: readonly string[],
  api: { getIssueAttribution: (id: string) => Promise<IssueAttribution> } = { getIssueAttribution },
): Promise<AttributionVerdict> {
  if (operators.length === 0) return { ok: true };
  if (!issueId) return { ok: false, reason: 'the webhook did not name the ticket, so who added the label cannot be checked' };
  try {
    return labelAttribution(await api.getIssueAttribution(issueId), labelName, operators, {
      checkEdits: false,
      labelId,
      requireAddEntry: action !== 'create',
    });
  } catch (e) {
    return { ok: false, reason: `its history could not be read: ${e instanceof Error ? e.message : String(e)}` };
  }
}
