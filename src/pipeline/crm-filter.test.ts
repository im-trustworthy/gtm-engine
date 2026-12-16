// crmFilter — the pre-qualify dedupe gate. Pins the three drop signals (DNC, in-flight engagement, the
// 30-day suppression ledger), the in-flight guard's fail-open-to-ledger degradation, and account pruning.

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../integrations/supabase', () => ({
  findSuppressionBatch: vi.fn().mockResolvedValue([]),
  findDncContactIds: vi.fn().mockResolvedValue([]),
  findInFlightContactApolloIds: vi.fn().mockResolvedValue([]),
}));

import { crmFilter } from './crm-filter';
import { findSuppressionBatch, findDncContactIds, findInFlightContactApolloIds } from '../integrations/supabase';
import { makeRunContext, makeCandidateContact, makeCandidatePool } from '../testkit/fixtures';

const mSuppress = findSuppressionBatch as unknown as ReturnType<typeof vi.fn>;
const mDnc = findDncContactIds as unknown as ReturnType<typeof vi.fn>;
const mInFlight = findInFlightContactApolloIds as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  mSuppress.mockReset().mockResolvedValue([]);
  mDnc.mockReset().mockResolvedValue([]);
  mInFlight.mockReset().mockResolvedValue([]);
});

const contact = (apolloContactId: string, over = {}) =>
  makeCandidateContact({ apolloContactId, accountRef: `acct_${apolloContactId}`, ...over });

describe('crmFilter — in-flight engagement drop (the duplicate-Touch-1 fix)', () => {
  it('drops a candidate whose apollo id is already in-flight (live/parked campaign or awaiting approval)', async () => {
    const pool = makeCandidatePool([contact('apc_1'), contact('apc_2')]);
    mInFlight.mockResolvedValue(['apc_2']); // apc_2 is mid-sequence / awaiting approval

    const res = await crmFilter(makeRunContext(), pool);

    expect(res.droppedInFlight).toBe(1);
    expect(res.dropped).toBe(1);
    expect(res.pool.contacts.map((c) => c.apolloContactId)).toEqual(['apc_1']);
    // the query is keyed on apollo_contact_id — exact, no dedupe-key fuzziness
    expect(mInFlight).toHaveBeenCalledWith(['apc_1', 'apc_2']);
  });

  it('prunes the account left with no kept contact after an in-flight drop', async () => {
    const pool = makeCandidatePool([contact('apc_1'), contact('apc_2')]);
    mInFlight.mockResolvedValue(['apc_2']);

    const res = await crmFilter(makeRunContext(), pool);

    expect(res.pool.accounts.map((a) => a.ref)).toEqual(['acct_apc_1']); // acct_apc_2 pruned
  });

  it('DNC takes priority over in-flight/suppression and is counted separately', async () => {
    const pool = makeCandidatePool([contact('apc_1')]);
    mDnc.mockResolvedValue(['apc_1']);
    mInFlight.mockResolvedValue(['apc_1']);

    const res = await crmFilter(makeRunContext(), pool);

    expect(res.droppedDnc).toBe(1);
    expect(res.droppedInFlight).toBe(0); // DNC branch returned first
    expect(res.pool.contacts).toHaveLength(0);
  });

  it('degrades to the ledger+DNC behavior (a runLog gap, never a throw) when the in-flight query fails', async () => {
    const pool = makeCandidatePool([contact('apc_1')]);
    mInFlight.mockRejectedValue(new Error('supabase down'));
    const ctx = makeRunContext();

    const res = await crmFilter(ctx, pool);

    expect(res.pool.contacts).toHaveLength(1); // NOT dropped — the run still proceeds
    expect(res.droppedInFlight).toBe(0);
    expect(ctx.runLog.some((g) => /in-flight check skipped/i.test(g.message))).toBe(true);
  });

  it('the three signals coexist, are each counted, and a clean candidate survives', async () => {
    const pool = makeCandidatePool([
      contact('apc_dnc', { companyName: 'DncCo', firstName: 'D' }),
      contact('apc_flight', { companyName: 'FlightCo', firstName: 'F' }),
      contact('apc_supp', { companyName: 'SuppCo', firstName: 'S' }),
      contact('apc_keep', { companyName: 'KeepCo', firstName: 'K' }),
    ]);
    mDnc.mockResolvedValue(['apc_dnc']);
    mInFlight.mockResolvedValue(['apc_flight']);
    // suppression is dedupe-key-based (company|first maskedLast, lowercased), not apollo-id-based
    mSuppress.mockResolvedValue([{ dedupeKey: 'suppco|s m.', reason: 'contacted_within_30d' }]);

    const res = await crmFilter(makeRunContext(), pool);

    expect({ dnc: res.droppedDnc, inFlight: res.droppedInFlight, supp: res.droppedSuppressed }).toEqual({ dnc: 1, inFlight: 1, supp: 1 });
    expect(res.dropped).toBe(3);
    expect(res.pool.contacts.map((c) => c.apolloContactId)).toEqual(['apc_keep']);
  });

  it('empty pool short-circuits with zero queries', async () => {
    const res = await crmFilter(makeRunContext(), { accounts: [], contacts: [], keyInsights: [] });
    expect(res.dropped).toBe(0);
    expect(res.droppedInFlight).toBe(0);
    expect(mInFlight).not.toHaveBeenCalled();
  });
});
