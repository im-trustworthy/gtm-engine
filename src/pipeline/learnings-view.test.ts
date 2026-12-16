// Scoped lesson injection. The load-bearing invariants, in order of blast radius:
//   1. QA/PM (the police) NEVER lose a binding lesson — no agent/channel/vertical scope can hide
//      an operatorCoaching entry from an enforcement point.
//   2. Flag off ⇒ the view is the IDENTITY (same reference out) — byte-identical agent inputs.
//   3. Absence widens, never narrows — a lesson without scope fields reaches everyone; a call
//      without opts sees every lesson.
//   4. Every PERSISTENT_LEARNINGS_KEYS entry has a registered disposition — adding a carried key
//      without registering how it's injected fails HERE, loudly.
//   5. Unknown keys are DROPPED (never silently injected).

import { describe, it, expect } from 'vitest';
import {
  learningsViewFor,
  unregisteredPersistentKeys,
  homogeneousChannel,
  LEARNINGS_VIEW_DISPOSITIONS,
  type LearningsAgentKey,
} from './learnings-view';
import { PERSISTENT_LEARNINGS_KEYS } from './brief';

const AGENTS: LearningsAgentKey[] = ['sdr', 'ae', 'drafter', 'qa', 'pm', 'analyst'];

/** A content blob exercising every rule class. */
const content = () => ({
  operatorCoaching: [
    { ticket: 'GTM-1', rule: 'general rule', agent: 'all' },
    { ticket: 'GTM-2', rule: 'drafter email rule', agent: 'Drafter', channel: 'email' },
    { ticket: 'GTM-3', rule: 'sdr rule, no scope fields', agent: 'SDR' },
    { ticket: 'GTM-4', rule: 'legacy entry, no agent field at all' },
    { ticket: 'GTM-5', rule: 'unknown-agent rule', agent: 'unknown' },
    { ticket: 'GTM-6', rule: 'fintech-vertical AE rule', agent: 'AE', vertical: 'fintech' },
  ],
  adoptedStrategy: [{ id: 'R-abc123', recommendation: 'lead with events' }],
  pendingStrategyRecs: [{ id: 'R-def456', recommendation: 'try X' }],
  analystNote: 'note',
  hookPerformance: [{ hookId: 'h1' }],
  conversionByTier: [{ tier: 'A' }],
  exhaustionLedger: [{ branch: 'close' }],
  experiments: [{ id: 'X-1' }],
  icpNotes: 'icp',
  operatorCoachingSeen: ['GTM-1|qa-fail'],
  adoptGestureSeen: ['t|2026'],
  unadoptedIds: ['R-zzz'],
  retiredLessons: [{ id: 'L0' }],
  pendingConsolidation: { mergeInto: 'L1' },
  someFutureKey: ['must be dropped'],
});

const rules = (view: Record<string, unknown> | null) =>
  ((view?.operatorCoaching ?? []) as Array<{ ticket: string }>).map((e) => e.ticket);

describe('flag off — identity passthrough', () => {
  it('returns the exact input reference for every agent (byte-identical inputs)', () => {
    const c = content();
    for (const a of AGENTS) {
      expect(learningsViewFor(a, c, { enabled: false })).toBe(c);
      expect(learningsViewFor(a, c)).toBe(c); // opts omitted entirely ⇒ same
    }
  });

  it('null stays null', () => {
    expect(learningsViewFor('qa', null, { enabled: true })).toBeNull();
    expect(learningsViewFor('qa', null)).toBeNull();
  });
});

describe('the police invariant — QA/PM never lose a binding lesson', () => {
  it.each(['qa', 'pm'] as const)('%s sees ALL six coaching entries regardless of agent/channel/vertical scope', (a) => {
    const view = learningsViewFor(a, content(), { enabled: true, channel: 'linkedin', vertical: 'agencies' });
    expect(rules(view)).toEqual(['GTM-1', 'GTM-2', 'GTM-3', 'GTM-4', 'GTM-5', 'GTM-6']);
  });

  it('the analyst also sees all entries (it must not recommend against any rule)', () => {
    const view = learningsViewFor('analyst', content(), { enabled: true, channel: 'x' });
    expect(rules(view)).toHaveLength(6);
  });

  it('a malformed (non-array) coaching blob passes through unfiltered — fail toward visibility', () => {
    const c = { ...content(), operatorCoaching: 'corrupt' as unknown };
    for (const a of AGENTS) {
      expect(learningsViewFor(a, c as Record<string, unknown>, { enabled: true })!.operatorCoaching).toBe('corrupt');
    }
  });
});

describe('worker scoping — agent / channel / vertical, absence widens', () => {
  it('the drafter gets all/unknown/legacy entries + its own; never the SDR/AE-scoped ones', () => {
    const view = learningsViewFor('drafter', content(), { enabled: true });
    expect(rules(view)).toEqual(['GTM-1', 'GTM-2', 'GTM-4', 'GTM-5']);
  });

  it('agent match is case-insensitive (entries carry "Drafter"/"SDR"; keys are lowercase)', () => {
    expect(rules(learningsViewFor('sdr', content(), { enabled: true }))).toContain('GTM-3');
  });

  it('an email-scoped drafter lesson is DROPPED from a linkedin-channel call', () => {
    const view = learningsViewFor('drafter', content(), { enabled: true, channel: 'linkedin' });
    expect(rules(view)).toEqual(['GTM-1', 'GTM-4', 'GTM-5']); // GTM-2 (email) gone
  });

  it('…but stays visible when the call has NO channel opt (mixed batch — absence widens)', () => {
    expect(rules(learningsViewFor('drafter', content(), { enabled: true }))).toContain('GTM-2');
  });

  it('…and when the call channel MATCHES', () => {
    expect(rules(learningsViewFor('drafter', content(), { enabled: true, channel: 'email' }))).toContain('GTM-2');
  });

  it('vertical scoping mirrors channel scoping for the AE', () => {
    expect(rules(learningsViewFor('ae', content(), { enabled: true, vertical: 'fintech' }))).toContain('GTM-6');
    expect(rules(learningsViewFor('ae', content(), { enabled: true, vertical: 'cpg' }))).not.toContain('GTM-6');
    expect(rules(learningsViewFor('ae', content(), { enabled: true }))).toContain('GTM-6'); // no opt ⇒ widened
  });

  it("a worker with zero matching entries gets NO operatorCoaching key (lean input), the police always keep it", () => {
    const c = { operatorCoaching: [{ ticket: 'GTM-9', rule: 'ae only', agent: 'AE' }] };
    expect(learningsViewFor('drafter', c, { enabled: true })!.operatorCoaching).toBeUndefined();
    expect(learningsViewFor('qa', c, { enabled: true })!.operatorCoaching).toEqual(c.operatorCoaching);
  });
});

describe('per-key dispositions', () => {
  it('plumbing ledgers are NEVER injected (any agent) — the token win', () => {
    for (const a of AGENTS) {
      const view = learningsViewFor(a, content(), { enabled: true })!;
      for (const k of ['operatorCoachingSeen', 'adoptGestureSeen', 'unadoptedIds', 'retiredLessons', 'pendingConsolidation']) {
        expect(view[k], `${k} leaked into ${a}`).toBeUndefined();
      }
    }
  });

  it('hookPerformance reaches everyone EXCEPT the PM (pm.md does not cite it)', () => {
    for (const a of AGENTS) {
      const view = learningsViewFor(a, content(), { enabled: true })!;
      if (a === 'pm') expect(view.hookPerformance).toBeUndefined();
      else expect(view.hookPerformance).toBeDefined();
    }
  });

  it('exhaustionLedger is SDR/AE only (targeting signal)', () => {
    for (const a of AGENTS) {
      const view = learningsViewFor(a, content(), { enabled: true })!;
      if (a === 'sdr' || a === 'ae') expect(view.exhaustionLedger).toBeDefined();
      else expect(view.exhaustionLedger).toBeUndefined();
    }
  });

  it('adoptedStrategy / pendingStrategyRecs / analystNote / conversionByTier reach everyone', () => {
    for (const a of AGENTS) {
      const view = learningsViewFor(a, content(), { enabled: true })!;
      for (const k of ['adoptedStrategy', 'pendingStrategyRecs', 'analystNote', 'conversionByTier', 'icpNotes']) {
        expect(view[k], `${k} missing from ${a}`).toBeDefined();
      }
    }
  });

  it('an UNKNOWN key is dropped from every scoped view', () => {
    for (const a of AGENTS) {
      expect(learningsViewFor(a, content(), { enabled: true })!.someFutureKey).toBeUndefined();
    }
  });
});

describe('registry completeness — every carried key is registered', () => {
  it('every PERSISTENT_LEARNINGS_KEYS entry has an explicit disposition', () => {
    expect(unregisteredPersistentKeys(PERSISTENT_LEARNINGS_KEYS.map((k) => k.key))).toEqual([]);
  });

  it("experiments is registered visible to sdr/ae/drafter/analyst — flag-on must not no-op it", () => {
    const rule = LEARNINGS_VIEW_DISPOSITIONS.experiments;
    expect(rule).toEqual({ kind: 'agents', agents: ['sdr', 'ae', 'drafter', 'analyst'] });
  });
});

describe('purity + helpers', () => {
  it('never mutates the input blob', () => {
    const c = content();
    const snapshot = JSON.parse(JSON.stringify(c));
    learningsViewFor('drafter', c, { enabled: true, channel: 'linkedin' });
    expect(c).toEqual(snapshot);
  });

  it('homogeneousChannel: single → the channel; mixed/empty → undefined (widen)', () => {
    expect(homogeneousChannel(['email', 'email'])).toBe('email');
    expect(homogeneousChannel(['email', 'linkedin'])).toBeUndefined();
    expect(homogeneousChannel([])).toBeUndefined();
    expect(homogeneousChannel([undefined, 'x'])).toBe('x'); // undefined entries don't break homogeneity
  });
});
