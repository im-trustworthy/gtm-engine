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

/** An agent's own ticket post (a bold role heading) — NEVER read as an operator command/gesture/ask. Every
 *  lane's own confirmation posts lead with one of these (e.g. "**PM — ..."), which is what makes them
 *  self-excluding from every gesture scan below AND from the requests-lane / PM-Review-queue "ask" windows
 *  (operatorNote, recentOperatorComments). */
export const AGENT_HEADING = /^\s*\*\*\s*(PM|QA|SDR|AE|Drafter|Final|Analyst|Operator|Approve to enrich)\b/i;

// ── Approve / hold (approvals.ts primary axis). "approve + edits: …" → approve, remainder kept as a note. ──
export const APPROVE_CMD = /^\s*(approve(d)?|lgtm|ship\s*it)\b/i;
export const HOLD_CMD = /^\s*(hold|skip|decline|pass)\b/i;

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
    APPROVE_CMD.test(body) ||
    HOLD_CMD.test(body) ||
    POSITIVE_CMD.test(body) ||
    MEETING_CMD.test(body) ||
    LINKEDIN_SENT_CMD.test(body) ||
    parseDispositionKeyword(body) !== null ||
    ADOPT_GESTURE_RE.test(body)
  );
}
