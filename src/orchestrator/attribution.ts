// Who put a label on a ticket. With GTM_OPERATOR_LINEAR_USERS set, a `request` or `intake` ticket is acted
// on only when the board shows an operator asked for it: a listed operator added the label (or created the
// ticket with it), and nobody outside the list has changed the title or description since. Edits by the
// engine's own Linear user are allowed too, because the engine edits its tickets (lead dossiers, revealed
// names); the engine never adds these two labels, so it never counts as the one who added them.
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
 * Whether the ticket's `labelName` label was added by someone in `operators` (lowercased ids/emails), and
 * every title or description change since was made by an operator or by `engine` (the engine's own Linear
 * user). Pure.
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
  engine: readonly string[] = [],
): AttributionVerdict {
  const want = labelName.toLowerCase();
  const label = a.labels.find((l) => l.name.toLowerCase() === want);
  if (!label) return { ok: false, reason: `the ticket no longer has the \`${labelName}\` label` };
  if (!a.complete) return { ok: false, reason: 'its history is too long to tell who added the label' };

  const adds = a.history.filter((h) => h.addedLabelIds.includes(label.id));
  const lastAdd = adds.reduce<IssueHistoryEntry | null>(
    (best, h) => (best === null || at(h.updatedAt ?? h.createdAt) >= at(best.updatedAt ?? best.createdAt) ? h : best),
    null,
  );
  const adder = lastAdd ? lastAdd.actor : a.creator;
  if (!listed(adder, operators)) {
    return { ok: false, reason: `the \`${labelName}\` label was added by someone not in GTM_OPERATOR_LINEAR_USERS` };
  }
  const since = lastAdd ? at(lastAdd.createdAt) : -Infinity;
  const editors = [...operators, ...engine];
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
