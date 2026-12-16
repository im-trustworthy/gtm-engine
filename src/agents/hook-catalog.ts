// Canonical hook catalog.
//
// A hook is the angle a draft opens with. Agents tag every lead and draft with a hook id, and the
// learning loop (ab_log, gtm_hook_performance) aggregates reply rates per id, so ids must be stable.
// The catalog itself is seller-specific and lives in the profile's hooks.json:
//   • HOOK_CATALOG is injected into the AE (qualify) and drafter inputs so they emit the exact `id`.
//   • normalizeHookId() collapses casing, separator and "hook-" prefix drift at the produce boundary
//     (qualify and draft output) and on the read path (recentHookIds over historical run_memory).
//
// The submit schemas deliberately accept any string rather than an enum of ids: an enum would reject a
// novel-but-valid angle mid-run. canonicalizeHookId below folds every id onto the catalog instead.

import { FALLBACK_HOOK_ID, loadHooks, type HookDefinition } from '../profile/index';

export type HookDef = HookDefinition;

/** The active profile's hooks, plus the fallback hook every unmappable angle folds onto. */
export const HOOK_CATALOG: HookDef[] = loadHooks();

/** Just the canonical ids. */
export const HOOK_IDS: string[] = HOOK_CATALOG.map((h) => h.id);

/** True iff `id` is exactly a canonical catalog id. The post-collapse invariant every PERSISTED hook
 *  id must satisfy — enforced by tests (and by canonicalizeHookId always returning a member). */
export function isCanonicalHook(id: string): boolean {
  return HOOK_IDS.includes(id);
}

/**
 * Canonicalize a hook id's FORM (not its meaning): lowercase, collapse any run of non-alphanumerics
 * (spaces, underscores, "+", punctuation) to a single hyphen, strip a leading "hook-" prefix, trim stray
 * hyphens. Folds "HOOK-Signal-Loss" / "hook_signal_loss" / "Signal Loss" onto clean bare slugs. Semantic
 * variants (a concept plus a qualifier) are left to canonicalizeHookId below; this only kills format drift.
 */
export function normalizeHookId(raw: string): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-') // any run of non-alphanumerics (spaces, _, +, punctuation) → one hyphen
    .replace(/^hook-/, '') // drop a leading hook- prefix (after lowercasing + separator-normalizing)
    .replace(/^-+|-+$/g, ''); // trim stray leading/trailing hyphens
}

// ── canonicalizeHookId: the produce-boundary guarantee ──
//
// normalizeHookId only kills FORM drift. Agents still mint SEMANTIC one-offs (a concept plus a
// qualifier, such as crm-cleanup-conversion) that catalog injection alone doesn't stop.
// canonicalizeHookId ALWAYS returns a HOOK_IDS member, so nothing downstream (drafts, ab_log,
// hook_performance) ever persists a non-canonical id. This is done at the produce boundary rather than as a
// z.enum on the submit schema: an enum there fires on RAW agent output in run-agent.ts before this
// collapse, forcing retries and timeouts that log nothing (see schemas.ts).
//
// We deliberately do NOT hard-enum or throw: an unmappable novel angle lands on FALLBACK_HOOK_ID (zero
// agent retries, the angle preserved in `original`), and every semantic or fallback collapse is logged by
// the caller (qualify.ts / draft.ts) to ctx.runLog and the brief, so a wrong fold is visible and
// reversible and a recurring `original` flags a real catalog gap.
//
// CONTRACT: every code path that PRODUCES a hook id for persistence must route it through this function
// (today: qualify.ts:assignedHookId and draft.ts:scrubDraft for draft() and redraft()). A new produce path
// that skips it is caught only by the isCanonicalHook test invariant, so keep that net in place.

export type HookCollapseMethod =
  | 'canonical' // input was already an exact catalog id (no change)
  | 'format' //   only casing/separator/prefix drift was folded (silent, benign)
  | 'semantic' // an off-catalog slug was mapped to the nearest canonical by token overlap (logged)
  | 'fallback'; // no canonical shared a token → routed to FALLBACK_HOOK_ID (logged)

export interface CanonicalHook {
  /** Always a member of HOOK_IDS. */
  id: string;
  /** The raw input (trimmed) — preserved for the collapse log so an off-catalog original stays visible. */
  original: string;
  method: HookCollapseMethod;
}

// Pure grammatical connectors only — dropping these keeps a fold driven by a CONTENT token, not "of"/"from".
// We intentionally do NOT stopword content words (crm, signal, board, …); those are what should match.
const HOOK_TOKEN_STOPWORDS = new Set(['from', 'the', 'a', 'an', 'of', 'to', 'for', 'and', 'or', 'with', 'in', 'on', 'by']);

/** Content tokens of a bare slug (hyphen-split, stopwords + empties dropped). */
function hookTokens(slug: string): string[] {
  return slug.split('-').filter((t) => t.length > 0 && !HOOK_TOKEN_STOPWORDS.has(t));
}

/** Canonical id → its content-token set, computed once (catalog order preserved for deterministic tie-break). */
const CANON_TOKENS: ReadonlyArray<{ id: string; tokens: ReadonlySet<string> }> = HOOK_CATALOG.map((h) => ({
  id: h.id,
  tokens: new Set(hookTokens(h.id)),
}));

/** How many canonical hooks contain each content token — the ambiguity map for the single-token fold
 *  rule below (a token in exactly one catalog id is unambiguous; a token shared by several is ambiguous). */
const CANON_TOKEN_COUNTS: ReadonlyMap<string, number> = (() => {
  const m = new Map<string, number>();
  for (const c of CANON_TOKENS) for (const t of c.tokens) m.set(t, (m.get(t) ?? 0) + 1);
  return m;
})();

/**
 * Map any raw hook id onto a CANONICAL catalog id. Order: (1) form-fold via normalizeHookId; if that is a
 * catalog id, return it ('canonical' if unchanged, else 'format'). (2) Else score token overlap against
 * every canonical id's content tokens and take the best (deterministic catalog-order tie-break); a best
 * score ≥ 1 shared content token → that id ('semantic'). (3) Else FALLBACK_HOOK_ID ('fallback'). PURE;
 * reads HOOK_CATALOG/HOOK_IDS at call time so a new catalog entry is picked up without code changes.
 */
export function canonicalizeHookId(raw: string): CanonicalHook {
  const original = String(raw ?? '').trim();
  const norm = normalizeHookId(raw);
  if (HOOK_IDS.includes(norm)) {
    return { id: norm, original, method: original === norm ? 'canonical' : 'format' };
  }
  const cand = hookTokens(norm);
  let best = { id: '', score: 0, sharedTokens: [] as string[] };
  if (cand.length > 0) {
    for (const c of CANON_TOKENS) {
      const shared = cand.filter((t) => c.tokens.has(t));
      if (shared.length > best.score) best = { id: c.id, score: shared.length, sharedTokens: shared }; // strict > → first (catalog order) wins ties
    }
  }
  // Fold rule: ≥2 shared content tokens is a confident semantic match. Exactly ONE shared token folds ONLY
  // when that token is UNAMBIGUOUS, meaning it appears in exactly one canonical id (e.g. 'crm' → dirty-crm),
  // so a common token can never pull a genuinely novel angle onto whichever hook comes first in catalog order. Ambiguous
  // single-token inputs land on FALLBACK_HOOK_ID (logged; `original` preserved), where a recurring one
  // flags a real catalog gap instead of silently corrupting that hook's ab_log/hook_performance attribution.
  if (best.score >= 2) return { id: best.id, original, method: 'semantic' };
  if (best.score === 1 && (CANON_TOKEN_COUNTS.get(best.sharedTokens[0]!) ?? 0) === 1) {
    return { id: best.id, original, method: 'semantic' };
  }
  return { id: FALLBACK_HOOK_ID, original, method: 'fallback' };
}
