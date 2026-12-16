// Outcome attribution + monotonic upgrade — the real updateAbLogOutcome against a faithful
// chainable Supabase mock, plus the pure stripReplyPrefix used for email subject matching. Fully inert.

import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state: { queue: Array<{ data?: unknown; error?: unknown; count?: number }>; chains: Array<{ table: string; calls: Array<[string, ...unknown[]]> }> } = {
    queue: [],
    chains: [],
  };
  const makeBuilder = (result: { data?: unknown; error?: unknown; count?: number }, calls: Array<[string, ...unknown[]]>) => {
    const b: Record<string | symbol, unknown> = new Proxy(
      {},
      {
        get(_t, prop: string | symbol) {
          if (prop === 'then') return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej);
          return (...args: unknown[]) => {
            calls.push([String(prop), ...args]);
            return b; // chainable — every method returns the same builder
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
vi.mock('./google-auth', () => ({ googleFetch: vi.fn() }));

import { updateAbLogOutcome, countEmailTouchesBySubject, reconcileEmailReplyOutcome } from './supabase';
import { stripReplyPrefix } from './gmail';

const lastChains = () => h.state.chains;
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

describe('stripReplyPrefix — normalize a reply subject for matching', () => {
  it.each([
    ['Re: Your launch', 'Your launch'],
    ['RE: re: Fwd: Your launch', 'Your launch'],
    ['Fw: Your launch', 'Your launch'],
    ['Your launch', 'Your launch'],
    ['   Re:   Spaced  ', 'Spaced'],
  ])('strips %j → %j', (input, expected) => {
    expect(stripReplyPrefix(input)).toBe(expected);
  });
});

describe('updateAbLogOutcome — monotonic upgrade ladder', () => {
  it("'reply' only targets rows currently no_reply", async () => {
    h.state.queue = [{ data: [{ id: 'a' }], error: null }];
    await updateAbLogOutcome('c1', 'reply');
    expect(hasCall(lastChains()[0]!, 'in', 'outcome', ['no_reply'])).toBe(true);
  });

  it("'positive' upgrades rows that are no_reply OR reply (so a prior auto-detected reply is raised)", async () => {
    h.state.queue = [{ data: [{ id: 'a' }], error: null }];
    await updateAbLogOutcome('c1', 'positive');
    expect(hasCall(lastChains()[0]!, 'in', 'outcome', ['no_reply', 'reply'])).toBe(true);
  });

  it("'meeting' upgrades no_reply / reply / positive (never the reverse)", async () => {
    h.state.queue = [{ data: [{ id: 'a' }], error: null }];
    await updateAbLogOutcome('c1', 'meeting');
    expect(hasCall(lastChains()[0]!, 'in', 'outcome', ['no_reply', 'reply', 'positive'])).toBe(true);
  });
});

describe('updateAbLogOutcome — touch-level attribution', () => {
  it('email subject scope selects the most-recent matching touch then upgrades it by id (capped to one)', async () => {
    h.state.queue = [
      { data: [{ id: 'touch1' }], error: null }, // SELECT most-recent matching subject
      { data: [{ id: 'touch1' }], error: null }, // UPDATE by id
    ];
    const n = await updateAbLogOutcome('c1', 'reply', undefined, { channel: 'email', subject: 'Your launch' });
    expect(n).toBe(1);
    const [sel, upd] = lastChains();
    expect(hasCall(sel!, 'eq', 'contact_id', 'c1')).toBe(true);
    expect(hasCall(sel!, 'eq', 'channel', 'email')).toBe(true);
    expect(hasCall(sel!, 'eq', 'subject', 'Your launch')).toBe(true);
    expect(hasCall(sel!, 'order', 'staged_at', { ascending: false })).toBe(true);
    expect(hasCall(sel!, 'limit', 1)).toBe(true); // capped to one — same-subject A/B can't both be credited
    expect(hasCall(upd!, 'eq', 'id', 'touch1')).toBe(true);
    expect(hasCall(upd!, 'in', 'outcome', ['no_reply'])).toBe(true);
  });

  it('mostRecentOnly selects the latest touch then upgrades it by id (guarded), 0 if none', async () => {
    h.state.queue = [
      { data: [{ id: 'latest' }], error: null }, // SELECT most-recent
      { data: [{ id: 'latest' }], error: null }, // UPDATE by id
    ];
    const n = await updateAbLogOutcome('c1', 'positive', undefined, { mostRecentOnly: true });
    expect(n).toBe(1);
    const [sel, upd] = lastChains();
    expect(hasCall(sel!, 'order', 'staged_at', { ascending: false })).toBe(true);
    expect(hasCall(sel!, 'limit', 1)).toBe(true);
    // crucially the SELECT is NOT filtered by outcome (picks the truly most-recent touch)...
    expect(sel!.calls.some((c) => c[0] === 'in' && c[1] === 'outcome')).toBe(false);
    // ...and the UPDATE is guarded by the upgrade ladder (so an already-credited touch no-ops → idempotent).
    expect(hasCall(upd!, 'in', 'outcome', ['no_reply', 'reply'])).toBe(true);
    expect(hasCall(upd!, 'eq', 'id', 'latest')).toBe(true);
  });

  it('mostRecentOnly returns 0 with no update when the contact has no touch', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await updateAbLogOutcome('c1', 'positive', undefined, { mostRecentOnly: true })).toBe(0);
    expect(lastChains()).toHaveLength(1); // select only, no update
  });

  it('surfaces a select error from the mostRecentOnly path', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(updateAbLogOutcome('c1', 'positive', undefined, { mostRecentOnly: true })).rejects.toThrow(/updateAbLogOutcome\(select\)/);
  });
});

describe('countEmailTouchesBySubject — distinguish "subject absent" from "already credited"', () => {
  it('counts email rows matching the subject (any outcome)', async () => {
    h.state.queue = [{ count: 2, data: null, error: null }];
    expect(await countEmailTouchesBySubject('c1', 'Your launch')).toBe(2);
    const chain = lastChains()[0]!;
    expect(hasCall(chain, 'eq', 'contact_id', 'c1')).toBe(true);
    expect(hasCall(chain, 'eq', 'channel', 'email')).toBe(true);
    expect(hasCall(chain, 'eq', 'subject', 'Your launch')).toBe(true);
  });
});

describe('reconcileEmailReplyOutcome — idempotent under the 7-day rescan (no cross-touch smear)', () => {
  it('subject present → credits via the SUBJECT path (no fallback)', async () => {
    h.state.queue = [
      { count: 1, data: null, error: null }, // countEmailTouchesBySubject → matches
      { data: [{ id: 'touch1' }], error: null }, // subject SELECT
      { data: [{ id: 'touch1' }], error: null }, // subject UPDATE
    ];
    expect(await reconcileEmailReplyOutcome('c1', 'Your launch', '2026-06-23T00:00:00Z')).toBe(1);
    expect(lastChains()).toHaveLength(3); // count + subject select + subject update — NO fallback
    expect(hasCall(lastChains()[1]!, 'eq', 'subject', 'Your launch')).toBe(true);
  });

  it('subject absent (edited) → falls back to the most-recent email touch', async () => {
    h.state.queue = [
      { count: 0, data: null, error: null }, // no touch carries this subject
      { data: [{ id: 'recent' }], error: null }, // fallback SELECT (most-recent)
      { data: [{ id: 'recent' }], error: null }, // fallback UPDATE
    ];
    expect(await reconcileEmailReplyOutcome('c1', 'Edited subject', '2026-06-23T00:00:00Z')).toBe(1);
    const fallbackSel = lastChains()[1]!;
    expect(fallbackSel.calls.some((c) => c[0] === 'eq' && c[1] === 'subject')).toBe(false); // NOT subject-scoped
    expect(hasCall(fallbackSel, 'order', 'staged_at', { ascending: false })).toBe(true);
  });

  it('REGRESSION: a re-seen reply (subject present but already credited) is a 0-row no-op — never smears to another touch', async () => {
    h.state.queue = [
      { count: 1, data: null, error: null }, // subject still matches the touch
      { data: [{ id: 'touch1' }], error: null }, // subject SELECT finds the (already-credited) touch
      { data: [], error: null }, // guarded UPDATE no-ops (touch1 already 'reply' → not below target)
    ];
    expect(await reconcileEmailReplyOutcome('c1', 'Your launch', '2026-06-24T00:00:00Z')).toBe(0);
    expect(lastChains()).toHaveLength(3); // count + subject select + subject update — crucially NO fallback chain
  });

  // Attribution proof: when a follow-up ab_log row exists, a reply earned by Touch-2
  // must credit the TOUCH-2 row, not Touch-1. The follow-up write stores the subject STRIPPED ("Your launch"),
  // the SAME value Touch-1 carries — so the subject-count matches (>0, no fallback) and the subject SELECT's
  // staged_at-desc ordering lands on the most-recent (Touch-2) row. This is the whole reason the follow-up write
  // stores the stripped subject: reconcileEmailReplyOutcome matches on stripReplyPrefix(reply), so a stored
  // "Re: Your launch" would MISS the "Your launch" lookup and the reply would fall back onto an unrelated touch.
  it('ATTRIBUTION: a reply after Touch-2 credits the most-recent (Touch-2) row via the staged_at-desc subject pick', async () => {
    // The reply subject "Re: Your launch" strips to "Your launch" — matching BOTH Touch-1 and Touch-2 (both
    // stored stripped). The subject SELECT orders staged_at desc + limit 1, so it selects the LATEST — Touch-2.
    h.state.queue = [
      { count: 2, data: null, error: null }, // countEmailTouchesBySubject → both touches carry "Your launch"
      { data: [{ id: 'touch2' }], error: null }, // subject SELECT (staged_at desc, limit 1) → the follow-up row
      { data: [{ id: 'touch2' }], error: null }, // guarded UPDATE credits touch2
    ];
    const n = await reconcileEmailReplyOutcome('c1', stripReplyPrefix('Re: Your launch'), '2026-07-02T00:00:00Z');
    expect(n).toBe(1);
    const [, sel, upd] = lastChains();
    // the SELECT is subject-scoped (matched "Your launch") and ordered so the most-recent touch wins…
    expect(hasCall(sel!, 'eq', 'subject', 'Your launch')).toBe(true);
    expect(hasCall(sel!, 'order', 'staged_at', { ascending: false })).toBe(true);
    expect(hasCall(sel!, 'limit', 1)).toBe(true);
    // …and the UPDATE credits THAT (Touch-2) row by id — NOT Touch-1, NOT every eligible row.
    expect(hasCall(upd!, 'eq', 'id', 'touch2')).toBe(true);
  });
});
