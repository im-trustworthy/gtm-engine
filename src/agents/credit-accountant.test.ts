import { describe, it, expect, beforeEach, vi } from 'vitest';

// The accountant reads/writes the credit ledger via these two supabase fns — mock both so the unit test
// exercises only the budget math, never a live DB.
vi.mock('../integrations/supabase', () => ({
  getMonthlyCreditsSpent: vi.fn(),
  recordCreditSpend: vi.fn(),
}));

import { CreditAccountant } from './credit-accountant';
import { getMonthlyCreditsSpent, recordCreditSpend } from '../integrations/supabase';

const mockMonth = getMonthlyCreditsSpent as unknown as ReturnType<typeof vi.fn>;
const mockRecord = recordCreditSpend as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  mockMonth.mockResolvedValue(0);
  mockRecord.mockResolvedValue(undefined);
});

describe('reserve — budget ceilings', () => {
  it('allows within both budgets and reports remaining after the reservation', async () => {
    const acc = new CreditAccountant('run1', 200, 2500);
    const r = await acc.reserve(10);
    expect(r.allowed).toBe(true);
    expect(r.remainingRun).toBe(190);
    expect(r.remainingMonth).toBe(2490);
  });

  it('refuses when the per-run budget would be exceeded', async () => {
    const acc = new CreditAccountant('run1', 15, 2500);
    expect((await acc.reserve(10)).allowed).toBe(true); // 10 inflight
    const r = await acc.reserve(10); // 10 + 10 > 15
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/per-run budget/);
  });

  it('refuses when the monthly cap would be exceeded (cross-run baseline)', async () => {
    mockMonth.mockResolvedValue(2495);
    const acc = new CreditAccountant('run1', 200, 2500);
    const r = await acc.reserve(10); // 2495 + 10 > 2500
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/monthly cap/);
  });

  it('FAILS CLOSED (refuses) when the monthly ledger read throws', async () => {
    mockMonth.mockRejectedValue(new Error('db down'));
    const acc = new CreditAccountant('run1', 200, 2500);
    const r = await acc.reserve(1);
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/unavailable|fail-closed/);
    expect(acc.takeGaps().length).toBeGreaterThan(0);
  });

  it('serializes concurrent reservations so only the budget-fitting one passes', async () => {
    const acc = new CreditAccountant('run1', 10, 2500);
    const results = await Promise.all([acc.reserve(6), acc.reserve(6)]); // 6 + 6 > 10
    expect(results.filter((r) => r.allowed).length).toBe(1);
  });
});

describe('confirm / release / spentThisRun', () => {
  it('confirm moves inflight → spent and writes the ledger', async () => {
    const acc = new CreditAccountant('run1', 200, 2500);
    await acc.reserve(10);
    await acc.confirm(10, 'apollo_org_enrich');
    expect(acc.spentThisRun).toBe(10);
    expect(mockRecord).toHaveBeenCalledWith({ runId: 'run1', endpoint: 'apollo_org_enrich', credits: 10 });
  });

  it('release frees a reservation so later spend fits the run budget again', async () => {
    const acc = new CreditAccountant('run1', 10, 2500);
    await acc.reserve(10); // run fully reserved
    acc.release(10); // Apollo call failed → no credit consumed
    expect((await acc.reserve(8)).allowed).toBe(true);
  });

  it('confirm never throws even if the ledger write fails twice (counts spend, surfaces a gap)', async () => {
    mockRecord.mockRejectedValue(new Error('write fail'));
    const acc = new CreditAccountant('run1', 200, 2500);
    await acc.reserve(5);
    await expect(acc.confirm(5, 'apollo_news_search')).resolves.toBeUndefined();
    expect(acc.spentThisRun).toBe(5); // local spend still counted
    expect(mockRecord).toHaveBeenCalledTimes(2); // retried once
    expect(acc.takeGaps().length).toBeGreaterThan(0); // ledger-write gap surfaced
  });

  it('a dropped ledger write still binds the monthly cap for the rest of the run (no silent uncapping)', async () => {
    // monthToDate stays 0 because the ledger write fails — getMonthlyCreditsSpent() sums the ledger, so it
    // never sees this spend. The accountant must carry it internally so the cap can't be loosened in-run.
    mockMonth.mockResolvedValue(0);
    mockRecord.mockRejectedValue(new Error('write fail'));
    const acc = new CreditAccountant('run1', 200, 10);
    await acc.reserve(7);
    await acc.confirm(7, 'apollo_org_enrich'); // ledger write drops → 7cr unpersisted, ledger still reads 0
    expect(acc.spentThisRun).toBe(7);
    // 7 (unpersisted) + 4 > 10 → must refuse even though the ledger read is still 0
    const r = await acc.reserve(4);
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/monthly cap/);
    expect(r.remainingMonth).toBe(3); // 10 - 7, not 10
  });

  it('a dropped write does not over-tighten: spend that still fits the cap is allowed', async () => {
    mockMonth.mockResolvedValue(0);
    mockRecord.mockRejectedValue(new Error('write fail'));
    const acc = new CreditAccountant('run1', 200, 10);
    await acc.reserve(7);
    await acc.confirm(7, 'apollo_org_enrich');
    expect((await acc.reserve(3)).allowed).toBe(true); // 7 + 3 == 10, fits
  });

  it('takeGaps drains (returns then clears)', async () => {
    mockMonth.mockRejectedValue(new Error('boom'));
    const acc = new CreditAccountant('run1', 200, 2500);
    await acc.reserve(1);
    expect(acc.takeGaps().length).toBe(1);
    expect(acc.takeGaps().length).toBe(0);
  });
});
