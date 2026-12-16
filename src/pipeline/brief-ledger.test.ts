// rollExhaustionLedger: the CAPPED rolling window that lets the exhaustion FAILURE ledger compound
// run-over-run (exhaustion is rare, so a per-run snapshot would evaporate the signal on the next empty run). Pure;
// reads the prior active learning's entries off ctx.learnings and appends this run's, keeping the most recent MAX.

import { describe, it, expect } from 'vitest';
import { rollExhaustionLedger, EXHAUSTION_LEDGER_MAX, carryForwardCoaching, carryForwardPersistent, PERSISTENT_LEARNINGS_KEYS } from './brief';
import { makeRunContext } from '../testkit/fixtures';
import type { ExhaustionLedgerEntry, LearningsDoc } from './types';

const entry = (account: string, outcome = 'no_response'): ExhaustionLedgerEntry => ({ branch: 'close', outcome, account, accountTier: 'A' });
const learningsWith = (ledger: unknown): LearningsDoc => ({ version: 1, content: { exhaustionLedger: ledger } as LearningsDoc['content'] });

describe('rollExhaustionLedger — capped rolling window', () => {
  it('no prior learning → returns just this run’s entries', () => {
    const ctx = makeRunContext({ exhaustionLedger: [entry('Northwind Labs')] });
    expect(rollExhaustionLedger(ctx)).toEqual([entry('Northwind Labs')]);
  });

  it('carries the prior active learning’s ledger FORWARD and appends this run (prior first, newest last)', () => {
    const ctx = makeRunContext({ learnings: learningsWith([entry('Contoso Analytics')]), exhaustionLedger: [entry('Northwind Labs')] });
    expect(rollExhaustionLedger(ctx)).toEqual([entry('Contoso Analytics'), entry('Northwind Labs')]);
  });

  it('an EMPTY run still carries the prior signal forward (does not evaporate it)', () => {
    const ctx = makeRunContext({ learnings: learningsWith([entry('Contoso Analytics'), entry('Northwind Labs')]), exhaustionLedger: [] });
    expect(rollExhaustionLedger(ctx)).toEqual([entry('Contoso Analytics'), entry('Northwind Labs')]);
  });

  it('caps at EXHAUSTION_LEDGER_MAX, dropping the OLDEST', () => {
    const prior = Array.from({ length: EXHAUSTION_LEDGER_MAX }, (_, i) => entry(`old-${i}`));
    const ctx = makeRunContext({ learnings: learningsWith(prior), exhaustionLedger: [entry('newest')] });
    const out = rollExhaustionLedger(ctx);
    expect(out).toHaveLength(EXHAUSTION_LEDGER_MAX);
    expect(out[out.length - 1]).toEqual(entry('newest')); // newest kept
    expect(out[0]).toEqual(entry('old-1')); // old-0 dropped
  });

  it('defensive: a non-array prior value resets to [] (never throws)', () => {
    const ctx = makeRunContext({ learnings: learningsWith('corrupt'), exhaustionLedger: [entry('Northwind Labs')] });
    expect(rollExhaustionLedger(ctx)).toEqual([entry('Northwind Labs')]);
  });
});

// carryForwardCoaching — the nightly brief rebuilds learnings content from scratch; this guards that it never
// CLOBBERS the operator's mistake-coaching rules (operatorCoaching) or the idempotency ledger
// (operatorCoachingSeen) the requests lane wrote between runs. If this carry-forward is dropped, these fail.
describe('carryForwardCoaching — nightly rebuild preserves operator coaching', () => {
  const built = () => ({ strategyRecs: [{ rec: 'x' }], exhaustionLedger: [entry('Northwind Labs')] });
  it('carries operatorCoaching + operatorCoachingSeen forward, leaving the freshly-built fields intact', () => {
    const active = { strategyRecs: [{ rec: 'OLD' }], operatorCoaching: [{ ticket: 'GTM-1', rule: 'never fabricate' }], operatorCoachingSeen: ['GTM-1|hallucination'] };
    const out = carryForwardCoaching(built(), active);
    expect(out.operatorCoaching).toEqual(active.operatorCoaching); // lessons preserved
    expect(out.operatorCoachingSeen).toEqual(active.operatorCoachingSeen); // dedup ledger preserved
    expect(out.strategyRecs).toEqual([{ rec: 'x' }]); // the rebuilt fields are NOT overwritten by the active copy
    expect(out.exhaustionLedger).toEqual([entry('Northwind Labs')]);
  });
  it('null/absent active content → omits the keys entirely (not undefined)', () => {
    const out = carryForwardCoaching(built(), null);
    expect('operatorCoaching' in out).toBe(false);
    expect('operatorCoachingSeen' in out).toBe(false);
  });
  it('a non-array coaching value is ignored (never throws, never carries garbage)', () => {
    const out = carryForwardCoaching(built(), { operatorCoaching: 'corrupt', operatorCoachingSeen: 42 });
    expect('operatorCoaching' in out).toBe(false);
    expect('operatorCoachingSeen' in out).toBe(false);
  });
});

// carryForwardPersistent — the generalized carry mechanism driven by PERSISTENT_LEARNINGS_KEYS, so a feature
// can add durable learnings keys without them being clobbered by the nightly rebuild. Each
// registered key must survive a simulated brief append; a wrong-typed/absent parent must OMIT (never throw); and
// UNregistered keys must keep being dropped (the nightly clobber is intentional).
describe('carryForwardPersistent — nightly rebuild preserves every registered durable key', () => {
  const built = () => ({ pendingStrategyRecs: [{ rec: 'FRESH' }], analystNote: 'today' });
  // A representative correct-shape value per registered key (array of dedup-strings for ledgers/rich arrays; a
  // single plain object for the arrayOrObject key).
  const sampleFor = (key: string, kind: string): unknown =>
    kind === 'arrayOrObject' ? { proposal: key, at: 'now' } : [`${key}-a`, `${key}-b`];

  it('registry lists the reserved keys (regression guard against an accidental drop)', () => {
    const keys = PERSISTENT_LEARNINGS_KEYS.map((k) => k.key);
    expect(keys).toEqual([
      'operatorCoaching', 'operatorCoachingSeen', 'adoptedStrategy', 'unadoptedIds',
      'adoptGestureSeen', 'experiments', 'pendingConsolidation', 'retiredLessons',
    ]);
    expect(keys).not.toContain('pendingStrategyRecs'); // must keep being REPLACED nightly (recommend-only)
  });

  for (const { key, kind } of PERSISTENT_LEARNINGS_KEYS) {
    it(`carries "${key}" forward when the active version has it with the expected shape`, () => {
      const value = sampleFor(key, kind);
      const out = carryForwardPersistent(built(), { [key]: value });
      expect(out[key]).toEqual(value);
      expect(out.pendingStrategyRecs).toEqual([{ rec: 'FRESH' }]); // freshly-built fields untouched
    });

    it(`omits "${key}" when the active value is the wrong type (a primitive) — never throws`, () => {
      const out = carryForwardPersistent(built(), { [key]: 'corrupt' });
      expect(key in out).toBe(false);
    });

    it(`omits "${key}" when the active version is null or absent`, () => {
      expect(key in carryForwardPersistent(built(), null)).toBe(false);
      expect(key in carryForwardPersistent(built(), {})).toBe(false);
    });
  }

  it('pendingConsolidation accepts a SINGLE plain object (replace-not-append)', () => {
    const proposal = { mergeInto: 'L1', drop: ['L2', 'L3'] };
    const out = carryForwardPersistent(built(), { pendingConsolidation: proposal });
    expect(out.pendingConsolidation).toEqual(proposal);
  });

  it('pendingConsolidation also accepts an array (arrayOrObject covers both)', () => {
    const out = carryForwardPersistent(built(), { pendingConsolidation: [{ a: 1 }] });
    expect(out.pendingConsolidation).toEqual([{ a: 1 }]);
  });

  it('an array-kind key rejects a plain object — only arrays carry', () => {
    const out = carryForwardPersistent(built(), { operatorCoaching: { not: 'an array' } });
    expect('operatorCoaching' in out).toBe(false);
  });

  it('a NULL value is omitted for both kinds (the typeof null === "object" hazard)', () => {
    const out = carryForwardPersistent(built(), { pendingConsolidation: null, operatorCoaching: null });
    expect('pendingConsolidation' in out).toBe(false); // arrayOrObject must not treat null as an object
    expect('operatorCoaching' in out).toBe(false);
  });

  it('COLLISION: when built content AND the parent both carry a registered key, the PARENT wins', () => {
    // Precedence contract (see the registry docblock): carried-active ALWAYS beats freshly-built, which is why
    // brief()'s freshly-built keys must stay disjoint from the registry (pinned in brief.test.ts).
    const out = carryForwardPersistent(
      { ...built(), operatorCoaching: [{ ticket: 'BUILT' }] },
      { operatorCoaching: [{ ticket: 'PARENT' }] },
    );
    expect(out.operatorCoaching).toEqual([{ ticket: 'PARENT' }]);
  });

  it('DROPS unregistered keys — the nightly clobber is intentional', () => {
    const active = { someRandomKey: [1, 2, 3], anotherOne: { x: 1 } };
    const out = carryForwardPersistent(built(), active);
    expect('someRandomKey' in out).toBe(false);
    expect('anotherOne' in out).toBe(false);
  });

  it('does NOT carry pendingStrategyRecs — the Analyst recs must be REPLACED nightly (recommend-only)', () => {
    const out = carryForwardPersistent(built(), { pendingStrategyRecs: [{ rec: 'STALE' }] });
    expect(out.pendingStrategyRecs).toEqual([{ rec: 'FRESH' }]); // the freshly-built content wins
  });

  it('is PURE — does not mutate DEEP-frozen inputs, shallow-copies values, and is idempotent (CAS retry runs it up to 3×)', () => {
    // Deep-freeze (Object.freeze is shallow — an in-place normalization of INNER entries would slip through it).
    const deepFreeze = <T>(o: T): T => {
      if (o !== null && typeof o === 'object') { Object.values(o).forEach(deepFreeze); Object.freeze(o); }
      return o;
    };
    const content = deepFreeze({ pendingStrategyRecs: [{ rec: 'FRESH' }] }) as Record<string, unknown>;
    const active = deepFreeze({
      operatorCoaching: [{ ticket: 'GTM-1', tags: ['fabrication'] }],
      pendingConsolidation: { mergeInto: 'L1', drop: ['L2'] },
    }) as Record<string, unknown>;
    const snapshot = JSON.stringify(active); // belt-and-braces: any mutation attempt shows up here too
    const a = carryForwardPersistent(content, active); // throws in strict mode if it writes ANY frozen level
    const b = carryForwardPersistent(content, active);
    expect(a).toEqual(b); // idempotent across retries
    expect(JSON.stringify(active)).toBe(snapshot); // inputs byte-identical after both calls
    // carried values are FRESH containers, not aliases of the (frozen) parent — a later mutation can't leak back
    expect(a.operatorCoaching).not.toBe(active.operatorCoaching);
    expect(a.pendingConsolidation).not.toBe(active.pendingConsolidation);
  });

  it('carryForwardCoaching is a thin alias of carryForwardPersistent', () => {
    expect(carryForwardCoaching).toBe(carryForwardPersistent);
  });
});
