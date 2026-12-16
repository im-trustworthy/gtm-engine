// Deterministic ids for the three "adopt-able" families: the Analyst's strategy recommendations (`R-`),
// consolidation proposals (`CONS-`) and experiment hypotheses (`X-`). One shared scheme so the operator's
// gesture grammar
// (`adopt <id>` / `unadopt <id>`, orchestrator/requests.ts) never has to fork per family.
//
// DETERMINISTIC BY DESIGN: `id = '<PREFIX>-' + sha256(normalize(text)).slice(0, 6)`. The Analyst has no
// memory of its own past output — it re-derives "the same" recommendation fresh every night from the
// current outcome data. Hashing the (normalized) text means that re-derived recommendation resolves to the
// SAME id run after run, so (a) the regen-dedup filter in pipeline/brief.ts can recognize "the operator
// already adopted this one" and drop it from the next `pendingStrategyRecs`, and (b) an old `adopt R-xxxxxx`
// comment keeps meaning the same thing even if the operator acts on it days after the brief that showed it.
//
// Stamped CODE-SIDE (pipeline/brief.ts, after the Analyst returns) — never inside the agent's own result
// schema, which stays loose (agents/schemas.ts AnalystResultSchema has no `id` field, by design: the SDK
// output is the recommendation text; the id is derived from it, not authored by the model).

import { createHash } from 'node:crypto';

export type StrategyIdPrefix = 'R' | 'CONS' | 'X';

/** Just the alternation + hex-run (no anchors), for splicing into a LARGER regex — e.g. the requests-lane
 *  gesture parser needs `^\s*(adopt|unadopt)\s+(<id>)\b` as ONE pattern. Keeping the token here (rather than
 *  re-typing the character class at the call site) means the id-minting side and the gesture-parsing side
 *  can never drift out of sync (e.g. if the hash length or prefix set ever changes). */
export const STRATEGY_ID_TOKEN = '(?:R|CONS|X)-[0-9a-f]{6}';

/** The full id shape, anchored — for validating a standalone id string. */
export const STRATEGY_ID_RE = new RegExp(`^${STRATEGY_ID_TOKEN}$`);

/**
 * Normalize a recommendation/proposal/hypothesis string before hashing, so trivial formatting drift (an
 * extra space, a trailing period some nights and not others) doesn't mint a NEW id for what is semantically
 * the same text. Order: lowercase → collapse every whitespace run to a single space → trim the ends (so a
 * run at either boundary collapses away entirely rather than leaving one stray space for the punctuation
 * strip to trip over) → strip trailing punctuation. Exported for the id-determinism tests.
 */
export function normalizeStrategyText(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.,!?;:]+$/, '');
}

/**
 * Mint the deterministic id for a piece of text: `<PREFIX>-` + the first 6 hex characters of the sha256 of
 * its normalized form. Same prefix + same (normalized) text ⇒ same id, forever.
 */
export function strategyId(prefix: StrategyIdPrefix, text: string): string {
  const hex = createHash('sha256').update(normalizeStrategyText(text)).digest('hex').slice(0, 6);
  return `${prefix}-${hex}`;
}

/**
 * Canonicalize a case-mangled id (uppercase the prefix, lowercase the hex). The gesture parser's regex is
 * /i-flagged — the operator types by hand, so `adopt r-AB12CD` must parse — but every STORED id (strategyId
 * output) is canonical and every ledger membership check (adoptedStrategy / unadoptedIds /
 * pendingStrategyRecs lookups) is exact-string. Parsers MUST run captures through this before any lookup, or
 * a case-mangled adopt reads as "aged out" and a case-mangled unadopt "succeeds" while the real directive
 * stays binding. Lives HERE (not in the parser) for the same reason STRATEGY_ID_TOKEN does: the minting side
 * and the parsing side of the scheme must never drift apart.
 */
export function canonicalStrategyId(id: string): string {
  const dash = id.indexOf('-');
  if (dash < 0) return id; // not id-shaped — defensive (the parser's regex never captures this)
  return id.slice(0, dash).toUpperCase() + '-' + id.slice(dash + 1).toLowerCase();
}
