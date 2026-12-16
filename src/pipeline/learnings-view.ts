// Scoped lesson injection. Stop injecting every lesson into every agent: each
// agent gets the slice of the learnings ledger that can change ITS behavior — relevance up, tokens
// down — without ever hiding a binding lesson from its enforcement point.
//
// DELIBERATELY CONSERVATIVE: every prompt that cites a key in its KNOWLEDGE HIERARCHY keeps it
// (all six cite `pendingStrategyRecs`; QA cites `hookPerformance`). The token win comes almost
// entirely from dropping the plumbing ledgers (`…Seen`, gesture/audit keys — ~15-20KB/call) and
// scoping `operatorCoaching` for the WORKING agents; QA + PM (the police) always see everything
// they enforce.
//
// FLAG: GTM_SCOPED_LEARNINGS (default off). Off ⇒ learningsViewFor is the IDENTITY — the exact
// object it was handed, byte-identical agent inputs (fixture-asserted). The flag rides in via
// opts.enabled from the caller's ctx.config; a site that forgets it gets passthrough (fail-open
// to today's behavior, never to a hidden lesson).

import type { Channel } from './types';

/** The six agent prompt keys (prompts/<agentKey>.md). */
export type LearningsAgentKey = 'sdr' | 'ae' | 'drafter' | 'qa' | 'pm' | 'analyst';

const ALL_AGENTS: readonly LearningsAgentKey[] = ['sdr', 'ae', 'drafter', 'qa', 'pm', 'analyst'];

/** How one learnings-content key is injected. `coaching` is the special operatorCoaching rule
 *  (QA/PM/Analyst full; SDR/AE/Drafter filtered by agent/channel/vertical, absence-widens). */
export type LearningsViewRule =
  | { kind: 'all' }
  | { kind: 'agents'; agents: readonly LearningsAgentKey[] }
  | { kind: 'never' }
  | { kind: 'coaching' };

/**
 * THE registry — every known learnings `content` key → its injection rule. Keys NOT registered
 * here are DROPPED from every scoped view (the unknown-key contract): a feature that adds a
 * carried key without registering its disposition is caught by the
 * every-persistent-key-registered test, not by silent injection or silent omission.
 */
export const LEARNINGS_VIEW_DISPOSITIONS: Record<string, LearningsViewRule> = {
  // ── Binding tiers ──
  // QA/PM enforce coaching rules (never blind the police); Analyst must not recommend against them.
  operatorCoaching: { kind: 'coaching' },
  // Operator-ratified strategy directives — binding on everyone (all six prompts cite the hierarchy).
  adoptedStrategy: { kind: 'all' },

  // ── Suggestions + analysis (every agent keeps the suggestion channel) ──
  pendingStrategyRecs: { kind: 'all' },
  strategyRecs: { kind: 'all' }, // legacy pre-rename key — older learnings versions may still carry it
  analystNote: { kind: 'all' },

  // ── Outcome data ──
  // pm.md does not cite hookPerformance — the one working-agent drop the spec makes explicitly.
  hookPerformance: { kind: 'agents', agents: ['sdr', 'ae', 'drafter', 'qa', 'analyst'] },
  conversionByTier: { kind: 'all' },
  // The exhaustion failure ledger = targeting signal for the sourcing/qualifying seats only.
  exhaustionLedger: { kind: 'agents', agents: ['sdr', 'ae'] },

  // ── Legacy curated notes (declared on LearningsDoc; keep visible everywhere) ──
  icpNotes: { kind: 'all' },
  verticalNotes: { kind: 'all' },
  voiceNotes: { kind: 'all' },

  // ── Running experiments steer the working agents + Analyst ──
  experiments: { kind: 'agents', agents: ['sdr', 'ae', 'drafter', 'analyst'] },

  // ── Plumbing: dedup ledgers + audit trail — never injected (this is most of the token win) ──
  operatorCoachingSeen: { kind: 'never' },
  adoptGestureSeen: { kind: 'never' },
  unadoptedIds: { kind: 'never' },
  retiredLessons: { kind: 'never' },
  pendingConsolidation: { kind: 'never' },
};


export interface LearningsViewOpts {
  /** ctx.config.scopedLearningsEnabled — off/absent ⇒ identity passthrough. */
  enabled?: boolean;
  /** The call's channel when it is HOMOGENEOUS (a single-channel draft batch); omit when mixed or
   *  unknown — absence widens (all channel-scoped lessons stay visible), never narrows. */
  channel?: Channel;
  /** Same contract as channel. */
  vertical?: string;
}

/** A coaching entry's scope fields (older entries carry none). */
interface CoachingScope {
  agent?: unknown; // offendingAgent: 'SDR'|'AE'|'Drafter'|'QA'|'PM'|'unknown' (legacy entries: missing)
  channel?: unknown; // 'email'|'linkedin'|'x'|'all' (missing = all)
  vertical?: unknown; // free string | 'all' (missing = all)
}

/** ABSENCE WIDENS, NEVER NARROWS — on both sides: a lesson without a scope field matches every
 *  call, and a call without an opt matches every lesson. */
function scopeMatches(entryValue: unknown, optValue: string | undefined): boolean {
  if (entryValue === undefined || entryValue === null || entryValue === '' || entryValue === 'all') return true;
  if (optValue === undefined) return true;
  return String(entryValue).toLowerCase() === optValue.toLowerCase();
}

function coachingEntryVisibleTo(agentKey: LearningsAgentKey, entry: CoachingScope, opts: LearningsViewOpts): boolean {
  // The police (QA/PM) + the Analyst always see every rule — they enforce/reason about all of them.
  if (agentKey === 'qa' || agentKey === 'pm' || agentKey === 'analyst') return true;
  const agent = String(entry.agent ?? 'all').toLowerCase();
  if (!(agent === 'all' || agent === 'unknown' || agent === agentKey)) return false;
  return scopeMatches(entry.channel, opts.channel) && scopeMatches(entry.vertical, opts.vertical);
}

/**
 * The single choke point: every learnings injection site routes its
 * `ctx.learnings?.content ?? null` through this. Never mutates the input — scoped views are fresh
 * shallow-copied objects; the flag-off path returns the INPUT REFERENCE (identity).
 */
export function learningsViewFor(
  agentKey: LearningsAgentKey,
  content: Record<string, unknown> | null,
  opts: LearningsViewOpts = {},
): Record<string, unknown> | null {
  if (!opts.enabled) return content; // flag off ⇒ byte-identical passthrough
  if (content === null || typeof content !== 'object') return content;

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(content)) {
    const rule = LEARNINGS_VIEW_DISPOSITIONS[key];
    if (!rule) continue; // unknown key ⇒ DROPPED (forces every new key to be registered)
    switch (rule.kind) {
      case 'never':
        break;
      case 'all':
        out[key] = value;
        break;
      case 'agents':
        if (rule.agents.includes(agentKey)) out[key] = value;
        break;
      case 'coaching': {
        if (!Array.isArray(value)) {
          // Defensive: a malformed coaching blob passes through UNFILTERED to the police, and to
          // workers too — fail toward visibility, never toward a silently-hidden binding rule.
          out[key] = value;
          break;
        }
        const entries = value.filter((e) => coachingEntryVisibleTo(agentKey, (e ?? {}) as CoachingScope, opts));
        if (entries.length > 0 || agentKey === 'qa' || agentKey === 'pm') out[key] = entries;
        break;
      }
    }
  }
  return out;
}

/** Which of the given persistent-key names lack an explicit disposition — the registry test feeds
 *  PERSISTENT_LEARNINGS_KEYS in (passed as an argument, NOT imported from ./brief, to keep this
 *  module cycle-free: brief.ts imports learningsViewFor). Adding a carried key without registering
 *  how it's injected fails that test loudly. */
export function unregisteredPersistentKeys(persistentKeys: readonly string[]): string[] {
  return persistentKeys.filter((k) => !(k in LEARNINGS_VIEW_DISPOSITIONS));
}

/** The channel opt for a lead batch: the shared channel when HOMOGENEOUS, else undefined (mixed
 *  batch ⇒ absence widens; a channel-scoped lesson must stay visible to the whole call). */
export function homogeneousChannel(channels: ReadonlyArray<Channel | undefined>): Channel | undefined {
  const set = new Set(channels.filter((c): c is Channel => c !== undefined));
  return set.size === 1 ? [...set][0] : undefined;
}
