// Shared operator-gesture vocabulary (interaction layer).
//
// Every lane that reads Linear comments for an operator SIGNAL — approvals.ts's approve/hold/outcome
// (positive/meeting)/LinkedIn-send/disposition axes, requests.ts's adopt/unadopt strategy axis, and the
// PM Review queue (GTM_PM_REVIEW_QUEUE, orchestrator/requests.ts processPmReviewQueue) — must agree on
// exactly what counts as "the operator gave a command" vs "the operator wrote a free-text ask". This module
// is the ONE place the keyword-prefix set lives; a forked copy rots (a gesture family added to one lane
// silently fails to exclude itself from another — the PM Review queue would then try to "handle" a plain
// `approve`/`hold` comment as if it were an ask). Every regex below is a LEADING-keyword match (the comment
// must START with it), tolerant of `**bold**`/`` `code` ``/emphasis wrapping via the same `^[*_\`~\s]+` strip
// every parser in this codebase applies — so prose that merely mentions "approve" in passing never triggers.
//
// SAFETY: pure string/regex logic only — no I/O, no agent calls.

import { parseDispositionKeyword } from './disposition';
import { STRATEGY_ID_TOKEN } from '../pipeline/strategy-id';
import type { IssueCommentRef } from '../integrations/linear';

/** An agent's own ticket post (a bold role heading) — NEVER read as an operator command/gesture/ask. Every
 *  lane's own confirmation posts lead with one of these (e.g. "**PM — ..."), which is what makes them
 *  self-excluding from every gesture scan below AND from the requests-lane / PM-Review-queue "ask" windows
 *  (operatorNote, recentOperatorComments). */
export const AGENT_HEADING = /^\s*\*\*\s*(PM|QA|SDR|AE|Drafter|Final|Analyst|Operator|Approve to enrich)\b/i;

// ── Approve / hold (approvals.ts primary axis). ──
// APPROVE_CMD only detects a comment that LEADS with an approve keyword; whether it IS an approval is
// parseApproveCommand's call (below). HOLD_CMD stays a plain leading-keyword match on purpose: reading too
// much as a hold only holds a lead, while a missed hold would let an older approve stand.
export const APPROVE_CMD = /^\s*(approve(d)?|lgtm|ship\s*it)\b/i;
export const HOLD_CMD = /^\s*(hold|skip|decline|pass)\b/i;

/** A note that opens with one of these words makes the approval conditional ("approve once you fix the
 *  subject", "approve: if the trigger is still live"), so it is not an approval. */
const CONDITIONAL_NOTE = /^(if|once|when|whenever|after|before|until|unless|provided|assuming|only|but|pending|as soon as)\b/i;

/**
 * Parse an approve command from a comment body (the agents' own posts are filtered out before this).
 *
 * THE RULE: an approval is the keyword (`approve`, `approved`, `lgtm`, `ship it`) at the start of the
 * comment, and on its first line it is followed by nothing but punctuation, emphasis or emoji, or by a separator
 * (`+`, `:`, `-`, `–`, `—`) that introduces a note. The note (the text after the separator, plus any later
 * lines) is kept, unless it opens with a conditional word (`if`, `once`, `when`, `after`, `until`, `but`,
 * …): a conditional approval is not an approval. So `approve`, `**LGTM!**` and `approve + edits: tighten the
 * subject` approve; `approve once you fix the subject`, `approve - but fix the subject first` and
 * `approved by legal?` do not. Returns the note ('' when there is none), or null when this is not an approval.
 */
export function parseApproveCommand(rawBody: string): { note: string } | null {
  const body = rawBody.trim().replace(/^[*_`~\s]+/, '');
  const m = /^(approve(d)?|lgtm|ship\s*it)\b/i.exec(body);
  if (!m) return null;
  const rest = body.slice(m[0].length);
  const nl = rest.search(/\r?\n/);
  const firstLine = (nl === -1 ? rest : rest.slice(0, nl)).replace(/^[*_`~]+/, '').trim();
  const laterLines = nl === -1 ? '' : rest.slice(nl).trim();
  let note: string;
  if (/^[.!*_`~\s\p{Extended_Pictographic}\p{Emoji_Modifier}\u{FE0F}\u{200D}]*$/u.test(firstLine)) {
    note = laterLines; // the keyword stands alone on its line
  } else if (/^[+:\-–—]/.test(firstLine)) {
    note = [firstLine.replace(/^[\s:+\-–—*_`~]+/, ''), laterLines].filter(Boolean).join('\n');
  } else {
    return null; // free text straight after the keyword: a sentence, not a command
  }
  note = note.replace(/[\s*_`~]+$/, '').trim();
  if (CONDITIONAL_NOTE.test(note)) return null;
  return { note };
}

// ── Outcome (positive/meeting → ab_log learning; approvals.ts — a SEPARATE axis from approve/hold: that
// gates whether a draft goes out, this records what happened AFTER it went out). ──
export const POSITIVE_CMD = /^\s*(positive|interested)\b/i;
export const MEETING_CMD = /^\s*(meeting|booked|demo)\b/i;

// ── LinkedIn-send declaration (approvals.ts — a fourth independent axis: a LinkedIn DM leaves no inbox
// trace, so the operator DECLARES the send). ──
export const LINKEDIN_SENT_CMD = /^\s*linkedin[-\s]?sent\b/i;

// ── Strategy-rec adoption (requests.ts newAdoptGestures) — a LEADING `adopt`/`unadopt` keyword + one of
// the three id prefixes (R-/CONS-/X-, via the shared STRATEGY_ID_TOKEN), tolerating an optional leading `[`
// or backtick before the id (the brief itself renders it wrapped that way). This regex only DETECTS the
// gesture; it doesn't capture/canonicalize the id — see requests.ts's newAdoptGestures for the full
// id-canonicalization contract (every captured id must go through canonicalStrategyId before any ledger
// lookup, since this regex is /i-flagged for hand-typed input). Does not collide with any gesture above —
// none share a first token with adopt/unadopt. ──
export const ADOPT_GESTURE_RE = new RegExp(`^\\s*(adopt|unadopt)\\s+[\\[\`]?(${STRATEGY_ID_TOKEN})\\b`, 'i');

/**
 * Whether `rawBody` (a raw Linear comment body) parses as ANY recognized operator gesture — approve/hold, an
 * outcome (positive/meeting), the LinkedIn-send declaration, a disp-* disposition keyword (close/timeout[
 * Nd]/multithread, via disposition.ts's parseDispositionKeyword), or an adopt/unadopt strategy gesture.
 *
 * WHY THIS EXISTS (GTM_PM_REVIEW_QUEUE): the PM Review queue selects cards by STATE (not the `request`
 * label) and, absent this check, would treat ANY newest operator comment as a free-text ask to plan and
 * answer — including a plain "approve" or "hold" meant for the approvals lane. This is the single shared
 * predicate both lanes call so the keyword-prefix set can never fork out of sync; each individual regex
 * above stays the source of truth for its OWN axis's exact parsing (approvals.ts's commandFromComments etc.
 * import them directly rather than re-deriving the list).
 */
export function isOperatorGesture(rawBody: string): boolean {
  const body = rawBody.trim().replace(/^[*_`~\s]+/, '');
  return (
    parseApproveCommand(body) !== null ||
    HOLD_CMD.test(body) ||
    POSITIVE_CMD.test(body) ||
    MEETING_CMD.test(body) ||
    LINKEDIN_SENT_CMD.test(body) ||
    parseDispositionKeyword(body) !== null ||
    ADOPT_GESTURE_RE.test(body)
  );
}

// ── Who may give a gesture (GTM_OPERATOR_LINEAR_USERS) ──

/** Whether `c` was written by a listed operator. An empty list means any board member counts (the
 *  default). Matches the author's Linear user id or email, case-insensitively; a comment with no user (an
 *  integration or bot) never matches a non-empty list. */
export function isOperatorAuthor(c: Pick<IssueCommentRef, 'userId' | 'userEmail'>, operators: readonly string[]): boolean {
  if (operators.length === 0) return true;
  const id = c.userId?.trim().toLowerCase();
  const email = c.userEmail?.trim().toLowerCase();
  return operators.some((o) => (id !== undefined && id !== '' && o === id) || (email !== undefined && email !== '' && o === email));
}

/**
 * Drop the comments no reader should treat as the operator's: with a non-empty allowlist, a comment is kept
 * only if a listed operator wrote it or it carries an agent heading. Agent posts are kept whoever wrote them
 * (the engine may post through an account that is not on the list) because no reader ever treats them as a
 * gesture or an ask; the PM Review queue still needs them to know what it has already answered. With an
 * empty list the issue is returned unchanged. When comments are dropped, `fetchedCommentCount` records how
 * many Linear returned, so a page-size truncation check still sees the full page. Pure.
 */
export function scopeCommentsToOperators<T extends { comments: IssueCommentRef[]; fetchedCommentCount?: number }>(issue: T, operators: readonly string[]): T {
  if (operators.length === 0) return issue;
  const kept = issue.comments.filter((c) => AGENT_HEADING.test(c.body.trim()) || isOperatorAuthor(c, operators));
  if (kept.length === issue.comments.length) return issue;
  return { ...issue, comments: kept, fetchedCommentCount: issue.fetchedCommentCount ?? issue.comments.length };
}
