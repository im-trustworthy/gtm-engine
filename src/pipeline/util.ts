// Small shared helpers for the pipeline phases.

import type { GapEntry, RunMemoryEntry, Draft, QaFlag, TriggerSource, Tier } from './types';
import { normalizeHookId, canonicalizeHookId } from '../agents/hook-catalog';

/** Distinct hook ids used in recent runs (from run_memory), so the Drafter picks fresh hooks and QA
 *  can verify the fresh-hook rule. Tolerant of either snake_case (db) or camelCase keys. Folds each id through
 *  canonicalizeHookId (not just form-normalize): historical run_memory can hold semantic one-offs
 *  (board-reporting-retail) and pre-canonicalization format drift, and the exclusion set must speak the SAME
 *  canonical vocabulary the Drafter now emits, or a "fresh" pick would silently repeat a prior hook under an
 *  alias. Ids that FORM-normalize to empty (blank / prefix-only garbage like 'hook-') are dropped FIRST — an
 *  empty id carries no content to fold, so it must never surface as an 'novel-angle' exclusion. A
 *  content-bearing id that maps to NO catalog hook deliberately DOES fold to 'novel-angle' — the same
 *  fold the produce boundary applies when writing new data — so the exclusion set matches what those rows
 *  would say if written today. */
export function recentHookIds(recentMemory: RunMemoryEntry[]): string[] {
  const ids = recentMemory.flatMap((m) =>
    (m.hooksTried ?? []).map((h) => {
      const raw = String((h as Record<string, unknown>).hook_id ?? (h as Record<string, unknown>).hookId ?? '');
      return normalizeHookId(raw) ? canonicalizeHookId(raw).id : '';
    }),
  );
  return Array.from(new Set(ids.filter(Boolean)));
}

export function gap(phase: string, message: string): GapEntry {
  return { phase, message, atIso: new Date().toISOString() };
}

export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Strip the em-dash / en-dash / double-hyphen "AI tell" from outreach copy (no double-dashes in
 * drafts). Replaces them with a single spaced hyphen; preserves newlines/formatting.
 */
export function cleanDashes(s: string): string {
  return s.replace(/[ \t]*(—|–|--)[ \t]*/g, ' - ');
}

/** Normalized suppression/dedupe key for a contact (matches db dedupe_key convention). Trims each part
 *  before lowercasing so an incidental whitespace diff across runs (' Acme ' vs 'Acme') can't produce a
 *  different key and miss a suppression (cross-run no-resend idempotency). */
export function dedupeKeyFor(c: { linkedinUrl?: string; companyName: string; firstName: string; maskedLastName: string }): string {
  if (c.linkedinUrl) return c.linkedinUrl.trim().toLowerCase();
  return `${c.companyName.trim()}|${c.firstName.trim()} ${c.maskedLastName.trim()}`.toLowerCase();
}

/** The run's idempotency key — date-only + triggerSource, so intra-day retries RESUME the same run_state
 *  row (openRunState is resume-on-key) rather than forking, and a manual run never collides with the cron. */
export function buildIdempotencyKey(nowIso: string, triggerSource: TriggerSource): string {
  return `${nowIso.slice(0, 10)}-${triggerSource}`;
}

/** Stable run-scoped identity of a draft across the QA revision round-trip (matches a verdict back to its
 *  draft). Keyed on isFollowup; within one run a contact has at most one follow-up touch, so this is a clean
 *  partition. The PERSISTED identity is (contact,channel,variant,touch_number) — see touchNumberOf / 0013. */
export function draftKey(d: Pick<Draft, 'apolloContactId' | 'channel' | 'variantId' | 'isFollowup'>): string {
  return `${d.apolloContactId}|${d.channel}|${d.variantId}|${d.isFollowup}`;
}

/** The persisted touch ordinal for a draft (0013 identity axis). Explicit touchNumber wins (the follow-up
 *  scheduler sets Touch-3 ⇒ 3); otherwise inferred from isFollowup as false→1 / true→2 — kept consistent
 *  with the migration's backfill so a follow-up draft never collapses onto the Touch-1 row's touch_number=1. */
export function touchNumberOf(d: Pick<Draft, 'touchNumber' | 'isFollowup'>): number {
  return d.touchNumber ?? (d.isFollowup ? 2 : 1);
}

/** Flagged drafts MINUS any that are also `passed` (passed wins): stops a malformed QA verdict that lists
 *  one draft in BOTH from letting the later flagged write clobber a PM-approved (passed) row. */
export function dropClobberedFlagged(passed: Draft[], flagged: Draft[]): Draft[] {
  const passedKeys = new Set(passed.map(draftKey));
  return flagged.filter((d) => !passedKeys.has(draftKey(d)));
}

/** Revision-loop pairing: match the Drafter's revised drafts back to their revision
 *  requests SAFELY, then re-stamp the identity axes. redraft()'s prompt demands exactly one revised draft per
 *  input, IN ORDER, with identity preserved — but nothing in code enforces count or order (the result schema
 *  only shapes each item). Blind index pairing would, on a dropped NON-TAIL item or a reordered return in a
 *  batch spanning several contacts, stamp contact X's identity onto contact Y's subject/body — which could then
 *  pass re-QA and stage as Y's draft carrying X's copy. Two passes instead:
 *    PASS 1 — exact draftKey match, order-independent (the overwhelming case,
 *             since the prompt demands identity be preserved). Only a UNIQUE key match is taken.
 *    PASS 2 — for requests still unmatched, index pairing (request i ↔ revised[i]) accepted ONLY when
 *             revised[i].apolloContactId matches the request's AND revised[i] wasn't consumed by pass 1.
 *             This recovers the identity-MUTATED return the re-stamp exists for, while making a
 *             cross-CONTACT mis-stamp impossible.
 *  Anything still unmatched gets NO entry → the caller's `?? current` fallback re-flags the ORIGINAL draft
 *  (safe degradation). Residual bounded case: same-contact A/B variants can still cross-pair
 *  when an identity-MUTATED item lands on a sibling request's index — via a reorder within that one contact,
 *  OR a DROPPED sibling shifting an identity-mutated survivor into the sibling's slot. Either way it stays
 *  bounded to one contact/lead, and every rescued draft is operator-reviewed before send.
 *  Returns: original request draftKey → revised draft re-stamped with all five identity axes
 *  (apolloContactId/channel/variantId/isFollowup/touchNumber — only subject/body/proof may change on a revision). */
export function pairRevisedByIdentity(requests: QaFlag[], revised: Draft[]): Map<string, Draft> {
  const out = new Map<string, Draft>();
  const consumed = new Set<number>(); // indexes of `revised` already claimed
  const stamp = (req: QaFlag, r: Draft): Draft => ({ ...r, apolloContactId: req.draft.apolloContactId, channel: req.draft.channel, variantId: req.draft.variantId, isFollowup: req.draft.isFollowup, touchNumber: req.draft.touchNumber });

  // PASS 1 — unique exact-key matches.
  const idxByKey = new Map<string, number[]>();
  revised.forEach((d, i) => {
    const k = draftKey(d);
    idxByKey.set(k, [...(idxByKey.get(k) ?? []), i]);
  });
  const unmatched: number[] = [];
  requests.forEach((req, i) => {
    const hits = idxByKey.get(draftKey(req.draft)) ?? [];
    if (hits.length === 1 && !consumed.has(hits[0]!)) {
      consumed.add(hits[0]!);
      out.set(draftKey(req.draft), stamp(req, revised[hits[0]!]!));
    } else {
      unmatched.push(i);
    }
  });

  // PASS 2 — same-contact index fallback for identity-mutated returns.
  for (const i of unmatched) {
    const req = requests[i]!;
    const r = revised[i];
    if (!r || consumed.has(i)) continue;
    if (r.apolloContactId !== req.draft.apolloContactId) continue;
    consumed.add(i);
    out.set(draftKey(req.draft), stamp(req, r));
  }
  return out;
}

/** Remaining rolling-7d email budget (advisory email cap): cap minus used, never negative. */
export function remainingEmailBudget(cap: number, used: number): number {
  return Math.max(0, cap - used);
}

/** A LinkedIn people-search URL for a contact whose real profile URL we don't have (the masked-name
 *  prospects from free People Search). Derives a keyword search from the parts we DO know — never the
 *  maskedLastName (it's obfuscated, so it would poison the search). Empty parts are dropped. */
export function linkedinSearchUrl(firstName?: string, company?: string, title?: string): string {
  const keywords = [firstName, company, title].filter(Boolean).join(' ');
  return `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(keywords)}`;
}

/** Map a qualification tier to Linear's native issue priority so the board sorts by urgency. Linear's
 *  encoding: 1 = Urgent (highest) … 4 = Low, 0 = No priority (linear.ts). */
export function tierToPriority(tier: Tier): number {
  switch (tier) {
    case 'A':
      return 1; // Urgent
    case 'B':
      return 2; // High
    case 'C':
      return 3; // Medium
    case 'D':
      return 4; // Low
    default:
      return 0; // No priority
  }
}
