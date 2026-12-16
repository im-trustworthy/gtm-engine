import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, cpSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  FALLBACK_HOOK_ID,
  ProfileError,
  checkProfile,
  loadCompanyMeta,
  loadHooks,
  loadScoring,
  loadSourcing,
  parseCompanyMeta,
  profileDir,
  profilePath,
  readProfileDoc,
  sizeFloorApplies,
} from './index';
import { groundingDocs } from '../grounding/registry';
import { REPO_ROOT } from '../paths';

const EXAMPLE = resolve(REPO_ROOT, 'profile');

describe('the shipped example profile', () => {
  it('loads cleanly', () => {
    expect(checkProfile({})).toEqual([]);
  });

  it('names the fictional example company', () => {
    expect(loadCompanyMeta({})).toEqual({ name: 'Brightwater Data', website: 'brightwater.example' });
  });

  it('has segments with unique keys and a target per segment', () => {
    const s = loadSourcing({});
    expect(s.segments.map((x) => x.key)).toEqual(['b2b_software', 'fintech', 'agencies']);
    expect(s.segments.every((x) => x.targetCount > 0)).toBe(true);
  });

  it('has rubric weights that sum to 100 and descending tier floors', () => {
    const sc = loadScoring({});
    const total = Object.values(sc.dimensions).reduce((n, d) => n + d.weight, 0);
    expect(total).toBe(100);
    expect(sc.tiers.A).toBeGreaterThan(sc.tiers.B);
    expect(sc.tiers.B).toBeGreaterThan(sc.tiers.C);
  });

  it('appends the fallback hook to the profile hooks', () => {
    const hooks = loadHooks({});
    expect(hooks.at(-1)!.id).toBe(FALLBACK_HOOK_ID);
    expect(hooks.filter((h) => h.id === FALLBACK_HOOK_ID)).toHaveLength(1);
  });
});

describe('GTM_PROFILE_DIR', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gtm-profile-'));
    cpSync(EXAMPLE, dir, { recursive: true });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('defaults to profile/ at the repo root', () => {
    expect(profileDir({})).toBe(EXAMPLE);
    expect(profileDir({ GTM_PROFILE_DIR: '   ' })).toBe(EXAMPLE);
  });

  it('resolves a relative path from the repo root and keeps an absolute path', () => {
    expect(profileDir({ GTM_PROFILE_DIR: 'profiles/acme' })).toBe(resolve(REPO_ROOT, 'profiles/acme'));
    expect(profileDir({ GTM_PROFILE_DIR: dir })).toBe(dir);
    expect(profilePath('voice', { GTM_PROFILE_DIR: dir })).toBe(join(dir, 'voice.md'));
  });

  it('reads documents from the configured directory', () => {
    writeFileSync(join(dir, 'voice.md'), '# Voice\nShort sentences.');
    expect(readProfileDoc('voice', { GTM_PROFILE_DIR: dir })).toContain('Short sentences.');
  });

  it('reports a missing file with the path and how to fix it', () => {
    rmSync(join(dir, 'audiences.md'));
    const problems = checkProfile({ GTM_PROFILE_DIR: dir });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/Profile file missing: .*audiences\.md/);
    expect(problems[0]).toMatch(/GTM_PROFILE_DIR/);
  });

  it('reports invalid JSON', () => {
    writeFileSync(join(dir, 'sourcing.json'), '{ not json');
    expect(() => loadSourcing({ GTM_PROFILE_DIR: dir })).toThrow(/sourcing\.json is not valid JSON/);
  });

  it('rejects rubric weights that do not sum to 100', () => {
    const sc = loadScoring({});
    sc.dimensions.icpFit.weight += 5;
    writeFileSync(join(dir, 'scoring.json'), JSON.stringify(sc));
    expect(() => loadScoring({ GTM_PROFILE_DIR: dir })).toThrow(ProfileError);
  });

  it('rejects duplicate segment keys', () => {
    const s = loadSourcing({});
    s.segments[1]!.key = s.segments[0]!.key;
    writeFileSync(join(dir, 'sourcing.json'), JSON.stringify(s));
    expect(() => loadSourcing({ GTM_PROFILE_DIR: dir })).toThrow(ProfileError);
  });

  it('rejects a segment key that is not lower_snake_case', () => {
    const s = loadSourcing({});
    s.segments[0]!.key = 'B2B Software';
    writeFileSync(join(dir, 'sourcing.json'), JSON.stringify(s));
    expect(() => loadSourcing({ GTM_PROFILE_DIR: dir })).toThrow(/lower_snake_case/);
  });

  it('rejects duplicate hook ids', () => {
    writeFileSync(
      join(dir, 'hooks.json'),
      JSON.stringify([
        { id: 'a-hook', label: 'A', use: 'x' },
        { id: 'a-hook', label: 'A again', use: 'y' },
      ]),
    );
    expect(() => loadHooks({ GTM_PROFILE_DIR: dir })).toThrow(/duplicate hook id "a-hook"/);
  });

  it('does not duplicate the fallback hook when the profile defines it', () => {
    writeFileSync(join(dir, 'hooks.json'), JSON.stringify([{ id: FALLBACK_HOOK_ID, label: 'Other', use: 'anything else' }]));
    expect(loadHooks({ GTM_PROFILE_DIR: dir }).map((h) => h.id)).toEqual([FALLBACK_HOOK_ID]);
  });

  it('points the grounding registry at the configured directory', () => {
    const docs = groundingDocs({ GTM_PROFILE_DIR: dir });
    expect(docs.find((d) => d.key === 'company')!.path).toBe(join(dir, 'company.md'));
    expect(docs.find((d) => d.key === 'voice')!.trust).toBe('voice_only');
  });
});

describe('parseCompanyMeta', () => {
  it('reads name and website from front matter', () => {
    expect(parseCompanyMeta('---\nname: Acme Co\nwebsite: acme.example\n---\n# Acme')).toEqual({ name: 'Acme Co', website: 'acme.example' });
  });

  it('accepts a quoted name and no website', () => {
    expect(parseCompanyMeta('---\nname: "Acme, Inc."\n---\n')).toEqual({ name: 'Acme, Inc.' });
  });

  it('requires a name', () => {
    expect(() => parseCompanyMeta('# No front matter')).toThrow(ProfileError);
    expect(() => parseCompanyMeta('---\nwebsite: acme.example\n---\n')).toThrow(ProfileError);
  });
});

describe('sizeFloorApplies', () => {
  const floor = { minEmployees: 50, reason: 'r' };
  const scoped = { minEmployees: 50, verticalKeywords: ['crypto', 'web3'], exceptVerticalKeywords: ['payments'], reason: 'r' };

  it('applies only to a known headcount strictly below the floor', () => {
    expect(sizeFloorApplies(floor, 49, undefined)).toBe(true);
    expect(sizeFloorApplies(floor, 50, undefined)).toBe(false);
    expect(sizeFloorApplies(floor, undefined, undefined)).toBe(false);
    expect(sizeFloorApplies(floor, Number.NaN, undefined)).toBe(false);
  });

  it('is off without a floor or with a zero floor', () => {
    expect(sizeFloorApplies(undefined, 1, undefined)).toBe(false);
    expect(sizeFloorApplies({ minEmployees: 0, reason: 'r' }, 1, undefined)).toBe(false);
  });

  it('a vertical-scoped floor needs a whole-word match', () => {
    expect(sizeFloorApplies(scoped, 5, 'Crypto exchange')).toBe(true);
    expect(sizeFloorApplies(scoped, 5, 'web3 tooling')).toBe(true);
    expect(sizeFloorApplies(scoped, 5, 'cryptography')).toBe(false);
    expect(sizeFloorApplies(scoped, 5, undefined)).toBe(false);
  });

  it('an exception word always wins', () => {
    expect(sizeFloorApplies(scoped, 5, 'crypto payments')).toBe(false);
    expect(sizeFloorApplies({ ...floor, exceptVerticalKeywords: ['consultancy'] }, 5, 'marketing consultancy')).toBe(false);
  });

  it('matches multi-word keywords across any whitespace', () => {
    expect(sizeFloorApplies({ ...floor, verticalKeywords: ['digital assets'] }, 5, 'Digital   assets custody')).toBe(true);
  });
});
