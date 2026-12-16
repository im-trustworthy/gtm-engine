import { describe, it, expect } from 'vitest';
import { normalizeHookId, canonicalizeHookId, isCanonicalHook, HOOK_CATALOG, HOOK_IDS } from './hook-catalog';
import { FALLBACK_HOOK_ID } from '../profile/index';

// These tests run against the example profile's hooks.json: signal-loss, dirty-crm, migration-moment,
// new-leader, post-funding-scale, board-reporting, agency-multiplier, plus the novel-angle fallback.

describe('normalizeHookId — collapses format drift onto a bare slug', () => {
  it.each([
    ['hook-signal-loss', 'signal-loss'],
    ['HOOK-EMERGING-AUTHENTIC', 'emerging-authentic'],
    ['hook_agency_multiplier_fintech', 'agency-multiplier-fintech'],
    ['Signal Loss', 'signal-loss'],
    ['  Dirty  CRM  ', 'dirty-crm'],
    ['Post-Funding+', 'post-funding'], // punctuation collapses
    ['signal-loss', 'signal-loss'], // already canonical
    ['HOOK-', ''],
    ['', ''],
  ])('normalizes %j → %j', (input, expected) => {
    expect(normalizeHookId(input)).toBe(expected);
  });

  it('is idempotent on canonical ids', () => {
    for (const id of HOOK_IDS) expect(normalizeHookId(id)).toBe(id);
  });

  it('tolerates non-string input', () => {
    expect(normalizeHookId(undefined as unknown as string)).toBe('');
    expect(normalizeHookId(null as unknown as string)).toBe('');
  });
});

describe('HOOK_CATALOG integrity', () => {
  it('every catalog id is already in canonical (normalized) form', () => {
    for (const h of HOOK_CATALOG) expect(normalizeHookId(h.id)).toBe(h.id);
  });
  it('ids are unique', () => {
    expect(new Set(HOOK_IDS).size).toBe(HOOK_IDS.length);
  });
  it('every entry has a non-empty id, label, and use', () => {
    for (const h of HOOK_CATALOG) {
      expect(h.id).toBeTruthy();
      expect(h.label).toBeTruthy();
      expect(h.use).toBeTruthy();
    }
  });
  it('HOOK_IDS mirrors the catalog ids', () => {
    expect(HOOK_IDS).toEqual(HOOK_CATALOG.map((h) => h.id));
  });
  it('always includes the fallback hook', () => {
    expect(HOOK_IDS).toContain(FALLBACK_HOOK_ID);
  });
});

describe('canonicalizeHookId — guarantees a catalog id at the produce boundary', () => {
  it('folds off-catalog concept + qualifier one-offs onto the right hook', () => {
    const cases: Array<[string, string, 'semantic' | 'fallback']> = [
      ['crm-migration-moment-q3', 'migration-moment', 'semantic'],
      ['crm-cleanup-conversion', 'dirty-crm', 'semantic'],
      ['crm-cleanup-sampling-conversion', 'dirty-crm', 'semantic'],
      ['board-reporting-retail', 'board-reporting', 'semantic'],
      ['cookie-signal-loss-recovery', 'signal-loss', 'semantic'],
      ['closed-community-conversion', FALLBACK_HOOK_ID, 'fallback'],
    ];
    for (const [raw, id, method] of cases) {
      const c = canonicalizeHookId(raw);
      expect(c.id, raw).toBe(id);
      expect(c.method, raw).toBe(method);
      expect(c.original).toBe(raw);
      expect(isCanonicalHook(c.id)).toBe(true);
    }
  });

  it('returns canonical ids unchanged with method "canonical" (no collapse)', () => {
    for (const id of HOOK_IDS) {
      const c = canonicalizeHookId(id);
      expect(c.id).toBe(id);
      expect(c.method).toBe('canonical');
    }
  });

  it('folds format drift (casing / separators / hook- prefix) as method "format"', () => {
    for (const raw of ['HOOK-Dirty-CRM', 'hook_dirty_crm', 'Dirty CRM']) {
      const c = canonicalizeHookId(raw);
      expect(c.id).toBe('dirty-crm');
      expect(c.method).toBe('format');
    }
  });

  it('routes a genuinely novel angle (no shared token) to the fallback', () => {
    const c = canonicalizeHookId('blockchain-defi-yield');
    expect(c.id).toBe(FALLBACK_HOOK_ID);
    expect(c.method).toBe('fallback');
  });

  it('is total: arbitrary / empty / non-string input always yields a canonical id', () => {
    const inputs = ['', '   ', '---', 'x', 'launch', 'community', 'a-b-c-d-e', undefined as unknown as string, null as unknown as string];
    for (const raw of inputs) {
      const c = canonicalizeHookId(raw);
      expect(isCanonicalHook(c.id)).toBe(true);
    }
  });
});

describe('single-token folds require an UNAMBIGUOUS token', () => {
  it('folds on one shared token when it maps to exactly one canonical (crm → dirty-crm)', () => {
    const c = canonicalizeHookId('crm-partnership-play');
    expect(c.id).toBe('dirty-crm');
    expect(c.method).toBe('semantic');
  });

  it('a confident multi-token match folds even with extra qualifiers', () => {
    const c = canonicalizeHookId('board-reporting-holiday-retail');
    expect(c.id).toBe('board-reporting'); // shares board+reporting (2)
    expect(c.method).toBe('semantic');
  });

  it("the example catalog has no ambiguous content tokens — the guard is armed for catalog growth", () => {
    // If a hook id shares a content token with another, single-token folds onto either become a
    // fallback instead of a catalog-order coin flip. This pins the example profile's state.
    const stop = new Set(['from', 'the', 'a', 'an', 'of', 'to', 'for', 'and', 'or', 'with', 'in', 'on', 'by']);
    const counts = new Map<string, number>();
    for (const h of HOOK_CATALOG) {
      for (const t of h.id.split('-').filter((t) => t && !stop.has(t))) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    const ambiguous = [...counts.entries()].filter(([, n]) => n > 1).map(([t]) => t);
    expect(ambiguous).toEqual([]);
  });

  it('tokens that appear in no hook id fall back', () => {
    const c = canonicalizeHookId('quarterly-pipeline');
    expect(c.id).toBe(FALLBACK_HOOK_ID);
  });
});
