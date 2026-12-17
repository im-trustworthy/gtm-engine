// Who put a label on a ticket, or moved it to a column. With GTM_OPERATOR_LINEAR_USERS set, an operator label
// or a move to Approved counts only when a listed operator made it (or created the ticket that way). For a
// `request` or `intake` ticket, whose description is what the engine acts on, nobody outside the list may have
// changed the title or description since either.
//
// The engine's own Linear user is trusted in two narrow ways. Its title and description edits are allowed (it
// writes lead dossiers and revealed names). And its `approved` label and move to Approved count, because the
// engine writes those only to mirror an approval it has already accepted from an operator (approvals.ts). It
// never adds `request`, `intake` or `run-now`, so for those labels it is never the one who added them.
//
// The facts come from Linear's issue history (`getIssueAttribution` in src/integrations/linear.ts). This
// file only judges them.

import { isOperatorAuthor } from './gesture';

export interface HistoryPerson {
  id: string | null;
  email: string | null;
}

/** One entry of an issue's history, reduced to what attribution needs. */
export interface IssueHistoryEntry {
  createdAt: string;
  /** Linear merges close edits into one entry, so a change can be later than the entry's createdAt. */
  updatedAt?: string;
  /** The user who made the change; null for an integration, automation or bot. */
  actor: HistoryPerson | null;
  addedLabelIds: string[];
  /** The entry changed the description. Linear can merge several edits into one entry. */
  updatedDescription: boolean;
  /** Everyone Linear lists as having edited the description in this entry. */
  descriptionEditors: HistoryPerson[];
  /** The entry changed the title. */
  titleChanged: boolean;
  /** The column the entry moved the card to, if it moved it. */
  toStateName?: string | null;
}

export interface IssueAttribution {
  creator: HistoryPerson | null;
  labels: Array<{ id: string; name: string }>;
  history: IssueHistoryEntry[];
  /** False when the history is longer than the engine reads; such a ticket cannot be attributed. */
  complete: boolean;
}

export type AttributionVerdict = { ok: true } | { ok: false; reason: string };

const listed = (p: HistoryPerson | null, people: readonly string[]): boolean =>
  p !== null && people.length > 0 && isOperatorAuthor({ userId: p.id, userEmail: p.email }, people);
const at = (iso: string | undefined): number => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? 0 : t;
};

/**
 * The operator labels that make the engine act on a ticket (README "Working the board"). Under
 * GTM_OPERATOR_LINEAR_USERS each counts only when a listed operator added it. `hold` is left out on purpose:
 * a hold never sends or spends anything, so a hold from anyone still holds. `request`, `intake` and `run-now`
 * are checked where they are read (Coordinator.listRequests, intake, the webhook).
 */
export const ATTRIBUTED_GESTURE_LABELS = ['approved', 'positive', 'meeting', 'linkedin-sent', 'disp-close', 'disp-timeout', 'disp-multithread'] as const;

/** The lowercased label names a gesture reader may act on: every label except the ones the Coordinator could
 *  not attribute to an operator. Write paths keep using `issue.labels`, so no label is ever removed from Linear. */
export function gestureLabelNames(issue: { labels: Array<{ name: string }>; unattributedLabels?: readonly string[] }): string[] {
  const skip = new Set(issue.unattributedLabels ?? []);
  return issue.labels.map((l) => l.name.toLowerCase()).filter((n) => !skip.has(n));
}

export interface AttributionOptions {
  /** The engine's own Linear user (lowercased id and email): its title and description edits are allowed. */
  engine?: readonly string[];
  /** Also refuse when someone outside the list changed the title or description after the label. For
   *  `request` and `intake`, whose description is what the engine acts on. Default true. */
  checkEdits?: boolean;
  /** Match the label by this id as well as by name (the run-now label can be configured by id). */
  labelId?: string;
  /** Refuse unless a history entry added the label, instead of falling back to the ticket's creator. For a
   *  label read from an update event, which must have been added by an update. */
  requireAddEntry?: boolean;
  /** The engine writes this label itself to mirror an operator's decision, so its own additions count too. */
  engineAdds?: boolean;
}

/**
 * Whether the ticket's `labelName` label was added by someone in `operators` (lowercased ids/emails), and,
 * with `checkEdits`, whether every title or description change since was made by an operator or by the
 * engine's own Linear user. Pure.
 *
 * The label counts from the LAST history entry that added it; if no entry did, it was on the ticket from
 * creation and counts as the creator's. Every title or description change whose entry was last updated at
 * or after that point is checked; an earlier edit was there for whoever added the label to see. An entry
 * with no user (an integration or automation) is never trusted, and a history too long to read in full
 * cannot be attributed.
 */
export function labelAttribution(
  a: IssueAttribution,
  labelName: string,
  operators: readonly string[],
  opts: AttributionOptions = {},
): AttributionVerdict {
  const want = labelName.toLowerCase();
  const label = a.labels.find((l) => l.name.toLowerCase() === want || (opts.labelId !== undefined && opts.labelId !== '' && l.id === opts.labelId));
  if (!label) return { ok: false, reason: `the ticket no longer has the \`${labelName}\` label` };
  if (!a.complete) return { ok: false, reason: 'its history is too long to tell who added the label' };

  const adds = a.history.filter((h) => h.addedLabelIds.includes(label.id));
  const lastAdd = adds.reduce<IssueHistoryEntry | null>(
    (best, h) => (best === null || at(h.updatedAt ?? h.createdAt) >= at(best.updatedAt ?? best.createdAt) ? h : best),
    null,
  );
  if (!lastAdd && opts.requireAddEntry) return { ok: false, reason: `Linear's history does not show who added the \`${labelName}\` label` };
  const adder = lastAdd ? lastAdd.actor : a.creator;
  if (!listed(adder, opts.engineAdds ? [...operators, ...(opts.engine ?? [])] : operators)) {
    return { ok: false, reason: `the \`${labelName}\` label was added by someone not in GTM_OPERATOR_LINEAR_USERS` };
  }
  if (opts.checkEdits === false) return { ok: true };
  const since = lastAdd ? at(lastAdd.createdAt) : -Infinity;
  const editors = [...operators, ...(opts.engine ?? [])];
  for (const h of a.history) {
    if (!h.updatedDescription && !h.titleChanged) continue;
    if (at(h.updatedAt ?? h.createdAt) < since) continue;
    const people = [h.actor, ...(h.updatedDescription ? h.descriptionEditors : [])];
    if (people.some((p) => !listed(p, editors))) {
      return { ok: false, reason: `the title or description was changed after the \`${labelName}\` label by someone not in GTM_OPERATOR_LINEAR_USERS` };
    }
  }
  return { ok: true };
}

/**
 * Whether the card's last move into the `stateName` column was made by someone in `operators`, or by the
 * engine's own Linear user (`engine`), which moves a card to Approved only to mirror an operator's approval.
 * With no history entry moving it there, the card was created in that column and the creator counts. Pure.
 */
export function stateAttribution(
  a: IssueAttribution,
  stateName: string,
  operators: readonly string[],
  engine: readonly string[] = [],
): AttributionVerdict {
  if (!a.complete) return { ok: false, reason: 'its history is too long to tell who moved it' };
  const want = stateName.toLowerCase();
  const lastMove = a.history
    .filter((h) => (h.toStateName ?? '').toLowerCase() === want)
    .reduce<IssueHistoryEntry | null>(
      (best, h) => (best === null || at(h.updatedAt ?? h.createdAt) >= at(best.updatedAt ?? best.createdAt) ? h : best),
      null,
    );
  const mover = lastMove ? lastMove.actor : a.creator;
  if (!listed(mover, [...operators, ...engine])) {
    return { ok: false, reason: `it was moved to ${stateName} by someone not in GTM_OPERATOR_LINEAR_USERS` };
  }
  return { ok: true };
}
