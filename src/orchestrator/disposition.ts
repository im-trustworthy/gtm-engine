// The exhaustion → re-engagement RECOMMENDATION (the branch point).
//
// When a sequence runs out with no reply, the PM surfaces three forks — CLOSE / TIMEOUT / MULTI-THREAD — plus a
// deterministic recommendation. The recommendation is a PURE function, NOT an LLM choice, so it is repeatable:
// it keys off the account tier (the AE's qualify output) + the AE's stored re-engage window.
// `now` is injected so the function stays pure/deterministic (no Date.now()).
//
// This module only computes the recommendation + formats the operator-facing comment; it does NOT enact (no
// re_engage_at write, no close, no recycle). Enactment lives in disposition-enact.ts; the multi-thread sibling
// is sourced by the recycle phase (recycle.ts).

export type Disposition = 'close' | 'timeout' | 'multithread';

/** The disp-* GESTURE label NAMES the disposition axis reads — the read-only operator answers. Consumed on
 *  enactment + wiped at re-surfacing so an old cycle's label can never replay as a fresh answer on the next
 *  exhaustion cycle. Kept here (the pure module approvals.ts / disposition-enact.ts /
 *  coordinator.ts all import) so every consumer agrees on the set. Distinct from coordinator's DISPOSITION_LABELS
 *  LabelSpec[] (which also carries the FUNCTIONAL needs-disposition/timeout labels for label creation). */
export const DISPOSITION_GESTURE_LABELS = ['disp-close', 'disp-timeout', 'disp-multithread'] as const;

/** ~30 days/month — the re-engage clock is coarse (a 1–3 month cool-down) by design, so an approximate month is
 *  intentional and adequate ("re-engage ~<date>"). Kept in one place so the formatter + the enactment
 *  agree on the same arithmetic. */
export const RE_ENGAGE_MONTH_MS = 30 * 86_400_000;

/** The re-engage clock `days` out from `now`, ISO. Injected `now` keeps callers pure/deterministic. */
export function reEngageAtFromDays(nowIso: string, days: number): string {
  return new Date(Date.parse(nowIso) + days * 86_400_000).toISOString();
}

/** The shape of a parsed disposition gesture. `overrideDays` rides only on a TIMEOUT (`timeout 90d`). */
export type DispositionGesture = { kind: 'close' | 'multithread' } | { kind: 'timeout'; overrideDays?: number };

/**
 * Parse an operator disposition gesture from a comment/label body (the keyword form of a `disp-*` label).
 * `close`/`cancel` (or `disp-close`) → CLOSE; `timeout`/`nurture` (or `disp-timeout`), optionally with an override
 * duration (`timeout 90d`, `disp-timeout 2mo`, `timeout 2`) → TIMEOUT; `multi-thread`/`multithread`/`recycle`
 * (or `disp-multithread`) → MULTI-THREAD (recycle a NEW contact at the same account; no override).
 * Pure: the body must LEAD with the keyword (so prose mentioning "close" in passing doesn't trigger).
 */
export function parseDispositionKeyword(body: string): DispositionGesture | null {
  const s = body.trim().replace(/^[*_`~\s]+/, ''); // tolerate **bold**/`code`/emphasis on the gesture
  if (/^(disp-)?(close|cancel)\b/i.test(s)) return { kind: 'close' };
  // Multi-thread BEFORE timeout: `multi-thread`/`recycle` lead-match cleanly and carry no duration override.
  if (/^(disp-)?(multi-?thread|recycle)\b/i.test(s)) return { kind: 'multithread' };
  const tm = s.match(/^(disp-)?(timeout|nurture)\b(.*)$/i);
  if (tm) {
    const overrideDays = parseDurationDays(tm[3] ?? '');
    return overrideDays != null ? { kind: 'timeout', overrideDays } : { kind: 'timeout' };
  }
  return null;
}

/** Resolve the Timeout clock for an operator `disp-timeout` gesture: an explicit override
 *  (`timeout 90d`) wins; else the AE's stored window; else the tier default; else 3mo (a never-discard floor for
 *  an untiered card the operator explicitly chose to nurture). Returns the concrete re-engage date + month count
 *  (the override's month count is informational, rounded from its days). Pure (injected `now`). */
export function timeoutClockForGesture(
  opts: { overrideDays?: number; storedMonths: number | null; tier: string | null },
  nowIso: string,
): { reEngageAtIso: string; reEngageMonths: number } {
  if (opts.overrideDays != null) {
    return { reEngageAtIso: reEngageAtFromDays(nowIso, opts.overrideDays), reEngageMonths: Math.max(1, Math.round(opts.overrideDays / 30)) };
  }
  const months = opts.storedMonths ?? defaultReEngageMonths(opts.tier) ?? 3;
  return { reEngageAtIso: reEngageAtFromDays(nowIso, months * 30), reEngageMonths: months };
}

/** Parse a LEADING `<n><unit?>` duration to DAYS — `d`/`day(s)` = days, `w`/`week(s)` = ×7, `mo`/`month(s)`/`m`
 *  or a BARE number = months (the reEngageMonths unit) ×30. Null if the text doesn't START with a positive
 *  number — anchored so an incidental digit (`timeout v2`) can't be read as the window. */
export function parseDurationDays(text: string): number | null {
  const m = text.trim().match(/^(\d+)\s*(d|days?|w|weeks?|mo|months?|m)?\b/i);
  if (!m) return null;
  const n = parseInt(m[1]!, 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] ?? '').toLowerCase();
  if (unit === 'd' || unit.startsWith('day')) return n;
  if (unit === 'w' || unit.startsWith('week')) return n * 7;
  return n * 30; // 'mo' / 'month(s)' / 'm' / no unit → months ×30
}

export interface DispositionInput {
  /** contacts.tier (A/B/C/D) — the account-value signal the AE produced at qualify. Null/unknown ⇒ treated as untiered. */
  tier: string | null;
  /** campaign_state.re_engage_months — the AE's per-lead window; null ⇒ the tier-driven default below. */
  reEngageMonths: number | null;
}

export interface DispositionRecommendation {
  disposition: Disposition;
  /** Months to cool down before re-qualifying — set for TIMEOUT, null for CLOSE (no nurture). */
  reEngageMonths: number | null;
  /** now + reEngageMonths, the Timeout clock the re-engage scheduler will read — null for CLOSE. */
  reEngageAtIso: string | null;
  /** Short human label for the recommended action, e.g. 'Timeout 2mo' / 'Cancel'. */
  recommendedLabel: string;
  /** One-line why, surfaced in the PM comment after "RECOMMENDED:". */
  rationale: string;
}

/** The tier-driven default re-engage window when the AE didn't set one (an older contact, or a backfilled
 *  campaign). A-tier is worth the slot back soonest; B/C wait longer for a fresh event.
 *  Untiered/D returns null — no account value to nurture, so the recommendation is CLOSE (no timer). */
export function defaultReEngageMonths(tier: string | null): number | null {
  switch (tier) {
    case 'A':
      return 1;
    case 'B':
      return 2;
    case 'C':
      return 3;
    default:
      return null;
  }
}

/**
 * The deterministic recommendation. Any TIERED account (A/B/C) ⇒ TIMEOUT — the SAFE DEFAULT (a *warm* account is
 * never auto-Cancelled): cool down then re-qualify on a FRESH trigger (never a re-send of the spent one). C is
 * included because it has a nurture window too (B/C→2–3) — recommending CLOSE for a tiered account would
 * auto-Cancel it after the 7-day grace. Only an UNTIERED account (D / null — "no fit") ⇒ CLOSE: no account value
 * to nurture. MULTI-THREAD is always OFFERED as an alternative but is never the auto-recommendation (recommending
 * it needs an explicit wrong-seat signal — no opens / role mismatch — that isn't computed), so the operator picks
 * it with a `disp-multithread` gesture.
 */
export function recommendDisposition(input: DispositionInput, nowIso: string): DispositionRecommendation {
  const tier = input.tier ?? null;
  const tiered = tier === 'A' || tier === 'B' || tier === 'C';
  if (!tiered) {
    return {
      disposition: 'close',
      reEngageMonths: null,
      reEngageAtIso: null,
      recommendedLabel: 'Cancel',
      rationale: `account ${tier ?? 'untiered'} — no account value to nurture; stop for good (learnings recorded).`,
    };
  }
  // A/B/C-tier: TIMEOUT at the AE's window, falling back to the tier default (A→1, B→2, C→3). The `?? 2` can't
  // actually fire for A/B/C (defaultReEngageMonths returns a number for each) but keeps the type honest.
  const months = input.reEngageMonths ?? defaultReEngageMonths(tier) ?? 2;
  const reEngageAtIso = new Date(Date.parse(nowIso) + months * RE_ENGAGE_MONTH_MS).toISOString();
  return {
    disposition: 'timeout',
    reEngageMonths: months,
    reEngageAtIso,
    recommendedLabel: `Timeout ${months}mo`,
    rationale: `account ${tier}-tier; cool down ${months}mo then re-qualify on a FRESH trigger (never a re-send of the original).`,
  };
}

/**
 * Format the PM's exhaustion comment — the recommended fork at top, the other two as override alternatives,
 * and the 7-day auto-apply note. Returns {heading, body} for `coordinator.postWork`, which wraps the heading in
 * `**…**` so the leading `PM —` trips the AGENT_HEADING filter (approvals.ts) — the comment is never misread as an
 * operator gesture. Pure (no I/O); the concrete re-engage date is already baked into `rec` by recommendDisposition.
 */
export function formatDispositionComment(rec: DispositionRecommendation, args: { maxTouches: number; account: string }): { heading: string; body: string } {
  const { maxTouches, account } = args;
  const acct = account || 'this account';
  const heading = `PM — Sequence exhausted · ${maxTouches}/${maxTouches} touches · no reply. Pick one:`;

  // Each fork's one-line option text, keyed to the gesture the operator drops to choose it.
  const options: Record<Disposition, string> = {
    timeout:
      rec.disposition === 'timeout'
        ? `\`disp-timeout\` — nurse it: cool down ${rec.reEngageMonths}mo (re-engage ~${rec.reEngageAtIso!.slice(0, 10)}), then re-qualify on a FRESH trigger only — never a re-send. Override the months with e.g. \`timeout 90d\`.`
        : `\`disp-timeout [90d]\` — nurse it: cool down (default ${defaultReEngageMonths('B')}mo), then re-qualify on a fresh trigger only.`,
    close: `\`disp-close\` — cancel for good: no fit / signal dead; learnings recorded.`,
    multithread: `\`disp-multithread\` — recycle: source a NEW contact at ${acct}, fresh sequence on a new card.`,
  };

  const order: Disposition[] = ['timeout', 'close', 'multithread'];
  const alternatives = order.filter((d) => d !== rec.disposition).map((d) => `• ${options[d]}`);

  const body = [
    `▸ **RECOMMENDED — ${rec.recommendedLabel}**: ${rec.rationale}`,
    '',
    'Alternatives (drop a label to override):',
    ...alternatives,
    '',
    `No action in 7 days → I auto-apply the recommendation (**${rec.recommendedLabel}**). Re-engagement is re-qualification, never a re-send of the spent trigger.`,
  ].join('\n');

  return { heading, body };
}
