// loadConfig clamps and phase gates. GTM_QA_REVISE_ROUNDS controls how many QA-to-drafter revision rounds a
// still-failing draft gets before it is held; it is clamped to [1, 2] because the follow-ups job has only
// the per-agent time cap. Phase A is the dry run and must never spend Apollo credits.

import { describe, it, expect, afterEach } from 'vitest';
import { loadConfig, parseOperatorList, validateConfig } from './config';

describe('loadConfig — GTM_QA_REVISE_ROUNDS clamp [1,2]', () => {
  const KEY = 'GTM_QA_REVISE_ROUNDS';
  afterEach(() => {
    delete process.env[KEY];
  });

  it('unset → default 1 (the one-revision loop)', () => {
    delete process.env[KEY];
    expect(loadConfig().qaReviseRounds).toBe(1);
  });

  it('0 → clamps UP to 1 (a typo can never disable the loop)', () => {
    process.env[KEY] = '0';
    expect(loadConfig().qaReviseRounds).toBe(1);
  });

  it('1 → 1', () => {
    process.env[KEY] = '1';
    expect(loadConfig().qaReviseRounds).toBe(1);
  });

  it('2 → 2', () => {
    process.env[KEY] = '2';
    expect(loadConfig().qaReviseRounds).toBe(2);
  });

  it('3 → clamps DOWN to 2 (the timeout-math ceiling)', () => {
    process.env[KEY] = '3';
    expect(loadConfig().qaReviseRounds).toBe(2);
  });

  it('garbage → falls back to the num() default 1', () => {
    process.env[KEY] = 'banana';
    expect(loadConfig().qaReviseRounds).toBe(1);
  });

  it('fractional input is TRUNCATED before clamping (1.5 → 1, 2.9 → 2) — the hold text says a whole number of revisions', () => {
    process.env[KEY] = '1.5';
    expect(loadConfig().qaReviseRounds).toBe(1);
    process.env[KEY] = '2.9';
    expect(loadConfig().qaReviseRounds).toBe(2);
  });

  it('empty string → default 1', () => {
    process.env[KEY] = '';
    expect(loadConfig().qaReviseRounds).toBe(1);
  });
});

describe('loadConfig — Phase A spends no Apollo credits', () => {
  const KEYS = ['GTM_ROLLOUT_PHASE', 'GTM_APOLLO_RUN_CREDIT_BUDGET', 'GTM_ENRICHMENT_BUDGET_CREDITS'];
  afterEach(() => {
    for (const k of KEYS) delete process.env[k];
  });

  it('defaults to Phase A with both budgets at zero', () => {
    const c = loadConfig();
    expect(c.rolloutPhase).toBe('A');
    expect(c.apolloRunCreditBudget).toBe(0);
    expect(c.nightlyEnrichmentBudgetCredits).toBe(0);
  });

  it('ignores budgets set in the environment while in Phase A', () => {
    process.env.GTM_APOLLO_RUN_CREDIT_BUDGET = '500';
    process.env.GTM_ENRICHMENT_BUDGET_CREDITS = '20';
    const c = loadConfig();
    expect(c.apolloRunCreditBudget).toBe(0);
    expect(c.nightlyEnrichmentBudgetCredits).toBe(0);
  });

  it('applies the budgets from Phase B on', () => {
    process.env.GTM_ROLLOUT_PHASE = 'B';
    process.env.GTM_ENRICHMENT_BUDGET_CREDITS = '20';
    const c = loadConfig();
    expect(c.apolloRunCreditBudget).toBe(200);
    expect(c.nightlyEnrichmentBudgetCredits).toBe(20);
  });
});

describe('GTM_OPERATOR_LINEAR_USERS — the operator allowlist', () => {
  const KEY = 'GTM_OPERATOR_LINEAR_USERS';
  afterEach(() => {
    delete process.env[KEY];
  });

  it('unset → empty (any board member counts, the previous behaviour)', () => {
    delete process.env[KEY];
    expect(loadConfig().operatorLinearUsers).toEqual([]);
  });

  it('parses ids and emails separated by commas or spaces, lowercased and deduplicated', () => {
    expect(parseOperatorList(' 6F1C2A3B-4D5E-4F60-8A7B-9C0D1E2F3A4B, robin@brightwater.example  Robin@Brightwater.example ,')).toEqual([
      '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b',
      'robin@brightwater.example',
    ]);
  });

  it('validateConfig accepts ids and emails', () => {
    process.env[KEY] = '6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b,robin@brightwater.example';
    expect(validateConfig(loadConfig()).filter((p) => p.includes(KEY))).toEqual([]);
  });

  it('validateConfig refuses a display name (anyone can change their own name, and it would match nobody)', () => {
    process.env[KEY] = 'Robin';
    expect(validateConfig(loadConfig()).some((p) => p.includes(KEY) && p.includes('"robin"'))).toBe(true);
  });
});
