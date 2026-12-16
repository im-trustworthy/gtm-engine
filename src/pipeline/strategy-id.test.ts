// The deterministic id scheme shared by every "adopt-able" family (R-/CONS-/X-). Pins the exact
// normalize() rules (lowercase, whitespace-collapse, trailing-punctuation strip) and the sha256-slice-6 id
// shape, since the whole adopt/unadopt gesture grammar (orchestrator/requests.ts) depends on a rec re-derived
// on a LATER night resolving to the SAME id as it did the night the operator saw it.

import { describe, it, expect } from 'vitest';
import { strategyId, normalizeStrategyText, canonicalStrategyId, STRATEGY_ID_RE, STRATEGY_ID_TOKEN } from './strategy-id';

describe('normalizeStrategyText', () => {
  it('lowercases', () => {
    expect(normalizeStrategyText('Scale Dirty-CRM Hooks')).toBe('scale dirty-crm hooks');
  });

  it('collapses internal whitespace runs to a single space', () => {
    expect(normalizeStrategyText('Scale   dirty-crm\thooks')).toBe('scale dirty-crm hooks');
  });

  it('collapses newlines too (a multi-line recommendation)', () => {
    expect(normalizeStrategyText('Scale dirty-crm\n\nhooks')).toBe('scale dirty-crm hooks');
  });

  it('trims leading/trailing whitespace', () => {
    expect(normalizeStrategyText('   scale dirty-crm hooks   ')).toBe('scale dirty-crm hooks');
  });

  it('strips trailing punctuation (period)', () => {
    expect(normalizeStrategyText('Scale dirty-crm hooks.')).toBe('scale dirty-crm hooks');
  });

  it('strips a RUN of trailing punctuation', () => {
    expect(normalizeStrategyText('Scale dirty-crm hooks?!')).toBe('scale dirty-crm hooks');
  });

  it('does NOT strip internal punctuation', () => {
    expect(normalizeStrategyText('Scale fintech, not agencies.')).toBe('scale fintech, not agencies');
  });

  it('a trailing-whitespace-then-punctuation string still normalizes to the bare text (trim precedes the strip)', () => {
    expect(normalizeStrategyText('Scale dirty-crm hooks.   ')).toBe('scale dirty-crm hooks');
  });
});

describe('strategyId — deterministic minting', () => {
  it('is deterministic: the same text mints the same id every time', () => {
    const a = strategyId('R', 'Scale dirty-crm hooks harder');
    const b = strategyId('R', 'Scale dirty-crm hooks harder');
    expect(a).toBe(b);
  });

  it('is stable across trivial re-derivation drift (extra whitespace, different trailing punctuation)', () => {
    const a = strategyId('R', 'Scale dirty-crm hooks harder.');
    const b = strategyId('R', '  Scale   dirty-crm hooks harder');
    expect(a).toBe(b);
  });

  it('is case-insensitive', () => {
    expect(strategyId('R', 'SCALE DIRTY-CRM HOOKS')).toBe(strategyId('R', 'scale dirty-crm hooks'));
  });

  it('different text mints a different id', () => {
    expect(strategyId('R', 'Scale dirty-crm hooks')).not.toBe(strategyId('R', 'Retire the signal-loss hook'));
  });

  it('the SAME text under different prefixes mints different ids (prefix is part of the identity)', () => {
    const r = strategyId('R', 'Consolidate the fintech and agencies segments');
    const cons = strategyId('CONS', 'Consolidate the fintech and agencies segments');
    expect(r).not.toBe(cons);
    expect(r.slice(2)).toBe(cons.slice(5)); // same hex suffix — only the prefix differs
  });

  it('matches the shared STRATEGY_ID_RE shape: <prefix>-<6 lowercase hex>', () => {
    for (const prefix of ['R', 'CONS', 'X'] as const) {
      const id = strategyId(prefix, 'some recommendation text');
      expect(id).toMatch(STRATEGY_ID_RE);
      expect(id).toBe(`${prefix}-${id.split('-')[1]}`);
      expect(id.split('-')[1]).toHaveLength(6);
      expect(id.split('-')[1]).toMatch(/^[0-9a-f]{6}$/);
    }
  });

  it('STRATEGY_ID_TOKEN splices into a larger pattern and matches the same ids STRATEGY_ID_RE does', () => {
    const id = strategyId('R', 'anything at all');
    const spliced = new RegExp(`^adopt (${STRATEGY_ID_TOKEN})$`);
    expect(spliced.test(`adopt ${id}`)).toBe(true);
  });

  it('is a real sha256-based hash, not a placeholder (spot-check the known digest)', () => {
    // sha256("scale dirty-crm hooks") = a well-known digest; first 6 hex chars pinned here so a future
    // accidental algorithm swap (e.g. to md5, or truncating differently) fails LOUDLY.
    expect(strategyId('R', 'scale dirty-crm hooks')).toBe('R-0e4033');
  });
});

describe('canonicalStrategyId — case-mangled operator input → canonical stored form', () => {
  it('uppercases the prefix and lowercases the hex', () => {
    expect(canonicalStrategyId('r-AB12CD')).toBe('R-ab12cd');
    expect(canonicalStrategyId('cons-ABCDEF')).toBe('CONS-abcdef');
    expect(canonicalStrategyId('x-1A2B3C')).toBe('X-1a2b3c');
  });

  it('leaves an already-canonical id unchanged', () => {
    expect(canonicalStrategyId('R-ab12cd')).toBe('R-ab12cd');
    expect(canonicalStrategyId('CONS-abcdef')).toBe('CONS-abcdef');
  });

  it('canonical output of strategyId round-trips through it unchanged', () => {
    const id = strategyId('R', 'anything at all');
    expect(canonicalStrategyId(id)).toBe(id);
  });

  it('defensive: a dash-less string passes through untouched (never throws)', () => {
    expect(canonicalStrategyId('garbage')).toBe('garbage');
  });
});
