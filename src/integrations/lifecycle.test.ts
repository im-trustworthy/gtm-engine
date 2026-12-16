// CRM lifecycle funnel (0011): advanceLifecycleStage is forward-only (monotonic) and stamps the entry time
// once. These tests pin the rank/below-set helper purely, and the query construction against a faithful
// chainable mock of the Supabase client (no live DB) — the monotonic guard is the whole point, so we assert it.

import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state: { queue: Array<{ data: unknown; error: unknown }>; chains: Array<{ table: string; calls: Array<[string, ...unknown[]]> }> } = {
    queue: [],
    chains: [],
  };
  const makeBuilder = (result: { data: unknown; error: unknown }, calls: Array<[string, ...unknown[]]>) => {
    const b: Record<string | symbol, unknown> = new Proxy(
      {},
      {
        get(_t, prop: string | symbol) {
          if (prop === 'then') return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej);
          return (...args: unknown[]) => {
            calls.push([String(prop), ...args]);
            return b;
          };
        },
      },
    );
    return b;
  };
  const client = {
    from(table: string) {
      const result = state.queue.shift() ?? { data: [], error: null };
      const calls: Array<[string, ...unknown[]]> = [];
      state.chains.push({ table, calls });
      return makeBuilder(result, calls);
    },
  };
  return { state, client };
});

vi.mock('@supabase/supabase-js', () => ({ createClient: () => h.client }));

import { advanceLifecycleStage, lifecycleStagesBelow, LIFECYCLE_RANK } from './supabase';

const hasCall = (chain: { calls: Array<[string, ...unknown[]]> }, method: string, ...args: unknown[]) =>
  chain.calls.some((c) => c[0] === method && args.every((a, i) => JSON.stringify(c[i + 1]) === JSON.stringify(a)));

beforeAll(() => {
  process.env.SUPABASE_URL = 'https://example-project.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
});
beforeEach(() => {
  h.state.queue = [];
  h.state.chains = [];
});

describe('lifecycleStagesBelow / LIFECYCLE_RANK — monotonic order', () => {
  it('ranks the funnel strictly increasing', () => {
    expect(LIFECYCLE_RANK).toEqual({ drafted: 1, sent: 2, replied: 3, positive: 4, meeting: 5, customer: 6 });
  });
  it('drafted (lowest) has nothing below', () => {
    expect(lifecycleStagesBelow('drafted')).toEqual([]);
  });
  it('each stage lists exactly the strictly-lower stages', () => {
    expect(lifecycleStagesBelow('sent')).toEqual(['drafted']);
    expect(lifecycleStagesBelow('replied')).toEqual(['drafted', 'sent']);
    expect(lifecycleStagesBelow('positive')).toEqual(['drafted', 'sent', 'replied']);
    expect(lifecycleStagesBelow('meeting')).toEqual(['drafted', 'sent', 'replied', 'positive']);
    expect(lifecycleStagesBelow('customer')).toEqual(['drafted', 'sent', 'replied', 'positive', 'meeting']);
  });
});

describe('advanceLifecycleStage — forward-only guarded write', () => {
  it("'drafted' (rank 1): guards on NULL-only (no empty .in()); seeds started_at; sets stage + stage_at", async () => {
    h.state.queue = [
      { data: [], error: null }, // seed lifecycle_started_at
      { data: [{ id: 'c1' }], error: null }, // guarded stage advance
    ];
    const n = await advanceLifecycleStage('c1', 'drafted', '2026-06-23T12:00:00.000Z');
    expect(n).toBe(1);

    const [seed, advance] = h.state.chains;
    // Seed: stamp lifecycle_started_at only where still null, for this contact.
    expect(seed!.table).toBe('contacts');
    expect(hasCall(seed!, 'update', { lifecycle_started_at: '2026-06-23T12:00:00.000Z' })).toBe(true);
    expect(hasCall(seed!, 'is', 'lifecycle_started_at', null)).toBe(true);
    expect(hasCall(seed!, 'eq', 'id', 'c1')).toBe(true);
    // Advance: set stage + stage_at, guarded NULL-only (drafted has nothing below — no `.in()`).
    expect(hasCall(advance!, 'update', { lifecycle_stage: 'drafted', lifecycle_stage_at: '2026-06-23T12:00:00.000Z' })).toBe(true);
    expect(hasCall(advance!, 'or', 'lifecycle_stage.is.null')).toBe(true);
    expect(hasCall(advance!, 'eq', 'id', 'c1')).toBe(true);
  });

  it("'meeting' (high rank): guards on NULL OR every strictly-lower stage", async () => {
    h.state.queue = [
      { data: [], error: null },
      { data: [{ id: 'c1' }], error: null },
    ];
    await advanceLifecycleStage('c1', 'meeting', '2026-06-23T12:00:00.000Z');
    const advance = h.state.chains[1]!;
    expect(hasCall(advance, 'update', { lifecycle_stage: 'meeting', lifecycle_stage_at: '2026-06-23T12:00:00.000Z' })).toBe(true);
    expect(hasCall(advance, 'or', 'lifecycle_stage.is.null,lifecycle_stage.in.(drafted,sent,replied,positive)')).toBe(true);
  });

  it('returns 0 when the guarded update matches no row (already at/above target — idempotent rescan)', async () => {
    h.state.queue = [
      { data: [], error: null }, // seed (no-op, started_at already set)
      { data: [], error: null }, // advance matched nothing
    ];
    expect(await advanceLifecycleStage('c1', 'sent')).toBe(0);
  });

  it('throws if the guarded update errors (surfaces a real DB failure)', async () => {
    h.state.queue = [
      { data: [], error: null },
      { data: null, error: { message: 'boom' } },
    ];
    await expect(advanceLifecycleStage('c1', 'sent')).rejects.toThrow(/advanceLifecycleStage/);
  });
});
