// markEmailDraftSent double-count guard (Phase-B reconciliation, money/idempotency path).
//
// One detected send = one email out. The guard: the SELECT filters send_status='approved_to_send'
// (so an already-'sent' draft is never re-selected → the nightly 7-day rescan can't double-count),
// orders by variant_id + limit(1) (deterministic, never flips both A/B variants), and the UPDATE
// re-asserts send_status='approved_to_send' (concurrent-flip safe). We exercise the REAL function
// against a faithful chainable mock of the Supabase client — no live DB.

import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';

const h = vi.hoisted(() => {
  const state: {
    queue: Array<{ data: unknown; error: unknown }>;
    chains: Array<{ table: string; calls: Array<[string, ...unknown[]]> }>;
    rpcQueue: Array<{ data: unknown; error: unknown }>;
    rpcCalls: Array<{ fn: string; args: unknown }>;
  } = {
    queue: [],
    chains: [],
    rpcQueue: [],
    rpcCalls: [],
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
    rpc(fn: string, args: unknown) {
      state.rpcCalls.push({ fn, args });
      return Promise.resolve(state.rpcQueue.shift() ?? { data: null, error: null });
    },
  };
  return { state, client };
});

vi.mock('@supabase/supabase-js', () => ({ createClient: () => h.client }));

import { markContactEmailBounced, markEmailDraftSent, markEmailDraftSentReturning, insertDraftEdit, getRecentDraftEdits, getExperimentCellStats, markSocialDraftSent, stampAbLogSentFromDrafts, abLogTouchExists, getHookPerformance, getConversionByTier, countApprovedSocialDrafts, countUnsentSocialDrafts, getActiveDraftsForContact, getContactCardContext, getBoardSnapshot, getContactDossier, setContactRevealedIdentity, recordStagedEmail, findContactByThreadId, findContactIdByEmail, setDraftGmailDraftId, setDraftGmailThreadId, upsertDraft, igniteOrAnchorCampaign, stopCampaign, getDueCampaigns, getCampaignState, getPriorTouches, advanceCampaignTouch, getContactWorkEmail, getEmailStagingBudget, UNCAPPED_EMAIL_STAGING_BUDGET, getAwaitingSendStalls, getCampaignsAwaitingDisposition, markCampaignNeedsDisposition, resolveDisposition, getDispositionContext, getCampaignsNeedingGrace, getTimeoutCampaignsDue, reEngageReset, closeReEngageCampaign, deferReEngage, getStrandedReEngageResets, reparkStrandedReEngage, getRecyclePendingCampaigns, getAccountCampaignContacts, getBenchContactsForAccount, setSpawnedContactId, degradeRecycleToTimeout, insertRunMetrics, getRunMetrics, findInFlightContactApolloIds, getLatestLearnings, appendLearningsWithRetry, findActiveAccountTicket, findBenchedAccountContactIds } from './supabase';

const hasCall = (chain: { calls: Array<[string, ...unknown[]]> }, method: string, ...args: unknown[]) =>
  chain.calls.some((c) => c[0] === method && args.every((a, i) => JSON.stringify(c[i + 1]) === JSON.stringify(a)));

beforeAll(() => {
  process.env.SUPABASE_URL = 'https://example-project.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
});
beforeEach(() => {
  h.state.queue = [];
  h.state.chains = [];
  h.state.rpcQueue = [];
  h.state.rpcCalls = [];
});

describe('markEmailDraftSent — at-most-one flip, idempotent on rescan', () => {
  it('no approved_to_send match → returns 0 and issues NO update', async () => {
    h.state.queue = [{ data: [], error: null }];
    const n = await markEmailDraftSent('c1', 'Subject A', '2026-06-23T00:00:00Z');
    expect(n).toBe(0);
    expect(h.state.chains).toHaveLength(1); // select only, no update chain
  });

  it('one match → flips exactly that row; SELECT is filtered + ordered + limited, UPDATE is guarded', async () => {
    h.state.queue = [
      { data: [{ id: 'd1', subject: 'Subject A', body: 'staged' }], error: null }, // SELECT
      { data: [{ id: 'd1' }], error: null }, // UPDATE returns the flipped row
    ];
    const n = await markEmailDraftSent('c1', 'Subject A', '2026-06-23T00:00:00Z');
    expect(n).toBe(1);

    const [sel, upd] = h.state.chains;
    // SELECT filters guarantee idempotency (already-'sent' never re-selected) + determinism.
    expect(hasCall(sel!, 'eq', 'contact_id', 'c1')).toBe(true);
    expect(hasCall(sel!, 'eq', 'channel', 'email')).toBe(true);
    expect(hasCall(sel!, 'eq', 'send_status', 'approved_to_send')).toBe(true);
    expect(hasCall(sel!, 'eq', 'subject', 'Subject A')).toBe(true);
    expect(hasCall(sel!, 'order', 'variant_id', { ascending: true })).toBe(true);
    // limit is 2, NOT 1 — the second row's existence is the A/B ambiguity signal (one extra row,
    // no extra query). The UPDATE below still flips AT MOST ONE row (by the first id).
    expect(hasCall(sel!, 'limit', 2)).toBe(true);
    // UPDATE flips by id AND re-asserts the guard (concurrent-flip safe).
    expect(hasCall(upd!, 'eq', 'id', 'd1')).toBe(true);
    expect(hasCall(upd!, 'eq', 'send_status', 'approved_to_send')).toBe(true);
  });

  // The returning variant's contract (markEmailDraftSent is its thin `n` wrapper).
  it('returning: single match → draft {id, subject, body} + ambiguous=false', async () => {
    h.state.queue = [
      { data: [{ id: 'd1', subject: 'Subject A', body: 'staged body' }], error: null },
      { data: [{ id: 'd1' }], error: null },
    ];
    const r = await markEmailDraftSentReturning('c1', 'Subject A', '2026-06-23T00:00:00Z');
    expect(r).toEqual({ n: 1, draft: { id: 'd1', subject: 'Subject A', body: 'staged body' }, ambiguous: false });
  });

  it('returning: TWO same-subject matches → still flips only the first, but ambiguous=true', async () => {
    h.state.queue = [
      { data: [{ id: 'd1', subject: 'S', body: 'variant A' }, { id: 'd2', subject: 'S', body: 'variant B' }], error: null },
      { data: [{ id: 'd1' }], error: null },
    ];
    const r = await markEmailDraftSentReturning('c1', 'S', '2026-06-23T00:00:00Z');
    expect(r.n).toBe(1);
    expect(r.ambiguous).toBe(true); // edit mining must skip this one
    const [, upd] = h.state.chains;
    expect(hasCall(upd!, 'eq', 'id', 'd1')).toBe(true); // deterministic first pick, at most one flip
  });

  it('returning: guarded update flips nothing (concurrent flip) → n=0, no draft', async () => {
    h.state.queue = [
      { data: [{ id: 'd1', subject: 'S', body: 'b' }], error: null },
      { data: [], error: null },
    ];
    const r = await markEmailDraftSentReturning('c1', 'S', '2026-06-23T00:00:00Z');
    expect(r.n).toBe(0);
    expect(r.draft).toBeUndefined();
  });

  // insertDraftEdit keep-first semantics + getRecentDraftEdits projection.
  it('insertDraftEdit upserts with ignoreDuplicates on draft_id (keep-first) and reports insertion', async () => {
    h.state.queue = [{ data: [{ id: 'de1' }], error: null }];
    const inserted = await insertDraftEdit({
      draftId: 'd1', contactId: 'c1', gmailMessageId: 'm1', stagedSubject: 'S', sentSubject: 'S',
      stagedBody: 'a', sentBody: 'b', normalizedIdentical: false,
    });
    expect(inserted).toBe(true);
    const [chain] = h.state.chains;
    expect(chain!.table).toBe('draft_edits');
    expect(chain!.calls.some((c) => c[0] === 'upsert' && JSON.stringify(c[2]).includes('"ignoreDuplicates":true'))).toBe(true);
  });

  it('insertDraftEdit on a duplicate (conflict swallowed) → returns false, no throw', async () => {
    h.state.queue = [{ data: [], error: null }]; // DO NOTHING → no row returned
    const inserted = await insertDraftEdit({
      draftId: 'd1', contactId: 'c1', gmailMessageId: null, stagedSubject: null, sentSubject: null,
      stagedBody: 'a', sentBody: 'b', normalizedIdentical: true,
    });
    expect(inserted).toBe(false);
  });

  it('getRecentDraftEdits filters to real edits, truncates bodies to 1200 chars, keeps row ids', async () => {
    h.state.queue = [{
      data: [{ id: 'de1', draft_id: 'd1', staged_subject: 'S', sent_subject: 'S2', staged_body: 'x'.repeat(2000), sent_body: 'y', created_at: '2026-07-09T00:00:00Z' }],
      error: null,
    }];
    const rows = await getRecentDraftEdits();
    const [chain] = h.state.chains;
    expect(hasCall(chain!, 'eq', 'normalized_identical', false)).toBe(true); // verbatim sends never load
    expect(hasCall(chain!, 'limit', 20)).toBe(true);
    expect(rows[0]!.id).toBe('de1');
    expect(rows[0]!.stagedBody).toHaveLength(1200); // Analyst input can't bloat
  });

  it('select found a row but the guarded update flips nothing (concurrent flip) → returns 0', async () => {
    h.state.queue = [
      { data: [{ id: 'd1' }], error: null },
      { data: [], error: null }, // UPDATE matched 0 rows (someone else flipped it)
    ];
    expect(await markEmailDraftSent('c1', 'Subject A', '2026-06-23T00:00:00Z')).toBe(0);
  });

  it('throws with a markEmailDraftSent(select) prefix on a select error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(markEmailDraftSent('c1', 'S', '2026-06-23T00:00:00Z')).rejects.toThrow(/markEmailDraftSent\(select\)/);
  });

  it('throws with a markEmailDraftSent(update) prefix on an update error', async () => {
    h.state.queue = [
      { data: [{ id: 'd1' }], error: null },
      { data: null, error: { message: 'boom' } },
    ];
    await expect(markEmailDraftSent('c1', 'S', '2026-06-23T00:00:00Z')).rejects.toThrow(/markEmailDraftSent\(update\)/);
  });
});

// LinkedIn: the social analogue of markEmailDraftSent: flip ONE PREPARED (not_sent OR approved_to_send) draft
// on a SPECIFIC social channel to 'sent' on the operator's declared send. NO subject match (a DM exposes no
// subject); channel filter is scoped to the gesture's channel (`.eq channel`, NOT `neq email`) so a linkedin-sent
// gesture never flips an X draft; flips a not_sent draft too (the operator's Ready-for-Review → In Sequence + tag
// workflow never approves first); deterministic (order+limit 1); guarded UPDATE for concurrent-flip + idempotency.
describe('markSocialDraftSent — at-most-one flip, channel-scoped, flips not_sent too, idempotent', () => {
  it('no prepared match → returns 0 and issues NO update', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await markSocialDraftSent('c1', 'linkedin', '2026-06-28T00:00:00Z')).toBe(0);
    expect(h.state.chains).toHaveLength(1); // select only
  });

  it('one match → flips it; SELECT filters channel=linkedin + send_status IN (not_sent, approved_to_send), ordered+limited, NO subject filter', async () => {
    h.state.queue = [
      { data: [{ id: 'd9' }], error: null }, // SELECT
      { data: [{ id: 'd9' }], error: null }, // guarded UPDATE
    ];
    expect(await markSocialDraftSent('c1', 'linkedin', '2026-06-28T00:00:00Z')).toBe(1);
    const [sel, upd] = h.state.chains;
    expect(hasCall(sel!, 'eq', 'contact_id', 'c1')).toBe(true);
    expect(hasCall(sel!, 'eq', 'channel', 'linkedin')).toBe(true); // scoped to the gesture's channel — NOT any non-email draft
    expect(sel!.calls.some((c) => c[0] === 'neq')).toBe(false);
    expect(hasCall(sel!, 'in', 'send_status', ['not_sent', 'approved_to_send'])).toBe(true); // flips a not_sent draft too
    expect(hasCall(sel!, 'order', 'variant_id', { ascending: true })).toBe(true);
    expect(hasCall(sel!, 'limit', 1)).toBe(true);
    expect(sel!.calls.some((c) => c[0] === 'eq' && c[1] === 'subject')).toBe(false); // a DM has no subject
    expect(hasCall(upd!, 'eq', 'id', 'd9')).toBe(true);
    expect(hasCall(upd!, 'in', 'send_status', ['not_sent', 'approved_to_send'])).toBe(true); // guard: not already 'sent'
  });

  it('guarded update flips nothing (concurrent flip to sent) → returns 0', async () => {
    h.state.queue = [{ data: [{ id: 'd9' }], error: null }, { data: [], error: null }];
    expect(await markSocialDraftSent('c1', 'linkedin', '2026-06-28T00:00:00Z')).toBe(0);
  });

  it('throws with a markSocialDraftSent(select) prefix on a select error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(markSocialDraftSent('c1', 'linkedin', '2026-06-28T00:00:00Z')).rejects.toThrow(/markSocialDraftSent\(select\)/);
  });
});

// 0022 sent axis — project the drafts send-flip onto ab_log.sent_at so hook/tier rates key on the SENT
// denominator. Two-step (PostgREST has no UPDATE…FROM): read the contact's SENT drafts, then stamp each
// matching still-NULL ab_log row on (contact,channel,touch,variant). Idempotent (sent_at IS NULL guard) +
// keyed off variant/touch, NOT subject (a follow-up's drafts "Re: X" ≠ its stripped ab_log "X").
describe('stampAbLogSentFromDrafts — mirror the draft flip onto ab_log.sent_at (0022)', () => {
  it('reads SENT drafts for the contact/channel, then stamps each matching ab_log row on the identity keys (NULL-only)', async () => {
    h.state.queue = [
      { data: [{ touch_number: 2, variant_id: 'followup-t2', sent_at: '2026-07-01T00:00:00Z' }], error: null }, // SELECT sent drafts
      { data: [{ id: 'ab1' }], error: null }, // UPDATE the matching ab_log row
    ];
    const n = await stampAbLogSentFromDrafts('c1', 'email');
    expect(n).toBe(1);
    const [sel, upd] = h.state.chains;
    // SELECT: the contact's SENT drafts with a real sent_at, on this channel.
    expect(sel!.table).toBe('drafts');
    expect(hasCall(sel!, 'eq', 'contact_id', 'c1')).toBe(true);
    expect(hasCall(sel!, 'eq', 'channel', 'email')).toBe(true);
    expect(hasCall(sel!, 'eq', 'send_status', 'sent')).toBe(true);
    expect(hasCall(sel!, 'not', 'sent_at', 'is', null)).toBe(true);
    // UPDATE: stamp the exact per-touch/per-variant ab_log row, ONLY where sent_at is still NULL (idempotent).
    expect(upd!.table).toBe('ab_log');
    expect(hasCall(upd!, 'update', { sent_at: '2026-07-01T00:00:00Z' })).toBe(true);
    expect(hasCall(upd!, 'eq', 'contact_id', 'c1')).toBe(true);
    expect(hasCall(upd!, 'eq', 'channel', 'email')).toBe(true);
    expect(hasCall(upd!, 'eq', 'touch_number', 2)).toBe(true);
    expect(hasCall(upd!, 'eq', 'variant_id', 'followup-t2')).toBe(true);
    expect(hasCall(upd!, 'is', 'sent_at', null)).toBe(true); // never overwrite an already-stamped value
    // deliberately NOT joined on subject (the "Re: X" vs "X" mismatch would miss every follow-up).
    expect(upd!.calls.some((c) => c[0] === 'eq' && c[1] === 'subject')).toBe(false);
  });

  it('a Touch-1 row with NULL variant_id is matched with .is(variant_id, null), not .eq', async () => {
    h.state.queue = [
      { data: [{ touch_number: 1, variant_id: null, sent_at: '2026-07-01T00:00:00Z' }], error: null },
      { data: [{ id: 'ab1' }], error: null },
    ];
    await stampAbLogSentFromDrafts('c1', 'email');
    const upd = h.state.chains[1]!;
    expect(hasCall(upd, 'is', 'variant_id', null)).toBe(true);
    expect(upd.calls.some((c) => c[0] === 'eq' && c[1] === 'variant_id')).toBe(false);
  });

  it('no SENT drafts → returns 0 and issues NO update chain', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await stampAbLogSentFromDrafts('c1', 'linkedin')).toBe(0);
    expect(h.state.chains).toHaveLength(1); // select only
  });

  it('stamps multiple touches (one UPDATE per sent draft); count sums the rows stamped', async () => {
    h.state.queue = [
      { data: [{ touch_number: 1, variant_id: 'v-a', sent_at: 't1' }, { touch_number: 2, variant_id: 'followup-t2', sent_at: 't2' }], error: null },
      { data: [{ id: 'ab1' }], error: null }, // touch 1
      { data: [{ id: 'ab2' }], error: null }, // touch 2
    ];
    expect(await stampAbLogSentFromDrafts('c1', 'email')).toBe(2);
    expect(h.state.chains).toHaveLength(3); // 1 select + 2 updates
  });

  it('throws with a stampAbLogSentFromDrafts(select) prefix on a select error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(stampAbLogSentFromDrafts('c1', 'email')).rejects.toThrow(/stampAbLogSentFromDrafts\(select\)/);
  });

  it('throws with a stampAbLogSentFromDrafts(update) prefix on an update error', async () => {
    h.state.queue = [
      { data: [{ touch_number: 2, variant_id: 'followup-t2', sent_at: 't2' }], error: null },
      { data: null, error: { message: 'boom' } },
    ];
    await expect(stampAbLogSentFromDrafts('c1', 'email')).rejects.toThrow(/stampAbLogSentFromDrafts\(update\)/);
  });
});

// The follow-up ab_log write's rescan-safety guard: does a row already exist for this
// exact touch? Keyed on (contact,channel,touch,variant), the persisted per-touch identity — never subject.
describe('abLogTouchExists — the follow-up double-log guard', () => {
  it('counts ab_log rows on the identity keys (head+count), returns true when > 0', async () => {
    h.state.queue = [{ data: null, error: null, count: 1 } as any];
    expect(await abLogTouchExists({ contactId: 'c1', channel: 'email', touchNumber: 2, variantId: 'followup-t2' })).toBe(true);
    const chain = h.state.chains[0]!;
    expect(chain.table).toBe('ab_log');
    expect(hasCall(chain, 'eq', 'contact_id', 'c1')).toBe(true);
    expect(hasCall(chain, 'eq', 'channel', 'email')).toBe(true);
    expect(hasCall(chain, 'eq', 'touch_number', 2)).toBe(true);
    expect(hasCall(chain, 'eq', 'variant_id', 'followup-t2')).toBe(true);
  });

  it('returns false on count 0', async () => {
    h.state.queue = [{ data: null, error: null, count: 0 } as any];
    expect(await abLogTouchExists({ contactId: 'c1', channel: 'email', touchNumber: 2, variantId: 'followup-t2' })).toBe(false);
  });

  it('a NULL variantId matches with .is(variant_id, null), not .eq', async () => {
    h.state.queue = [{ data: null, error: null, count: 0 } as any];
    await abLogTouchExists({ contactId: 'c1', channel: 'email', touchNumber: 1, variantId: null });
    const chain = h.state.chains[0]!;
    expect(hasCall(chain, 'is', 'variant_id', null)).toBe(true);
    expect(chain.calls.some((c) => c[0] === 'eq' && c[1] === 'variant_id')).toBe(false);
  });

  it('throws with an abLogTouchExists prefix on error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } } as any];
    await expect(abLogTouchExists({ contactId: 'c1', channel: 'email', touchNumber: 2, variantId: 'v' })).rejects.toThrow(/abLogTouchExists/);
  });
});

// 0022 readers — the sent-denominator rate rows. The KEY mapping: a NULL rate (nullif → nothing sent yet) must
// stay null (so the Analyst reads "—", not "0%"); total_sent is a new first-class column; the *_staged rates
// carry the legacy directional view.
describe('getHookPerformance / getConversionByTier — map total_sent + null-preserving rates (0022)', () => {
  it('maps total_sent, sent-based rates, and staged rates; a null rate stays null (not coerced to 0)', async () => {
    h.state.rpcQueue = [{ data: [
      { hook_id: 'new-leader', variant_id: 'v1', channel: 'email', total_staged: 10, total_sent: 4, reply_count: 1, positive_count: 0, reply_rate: 25.0, positive_rate: 0.0, reply_rate_staged: 10.0, positive_rate_staged: 0.0 },
      { hook_id: 'post-funding-scale', variant_id: null, channel: 'email', total_staged: 3, total_sent: 0, reply_count: 0, positive_count: 0, reply_rate: null, positive_rate: null, reply_rate_staged: 0.0, positive_rate_staged: 0.0 },
    ], error: null }];
    const rows = await getHookPerformance(30);
    expect(h.state.rpcCalls[0]!.fn).toBe('gtm_hook_performance');
    expect(rows[0]).toMatchObject({ hookId: 'new-leader', totalStaged: 10, totalSent: 4, replyCount: 1, replyRate: 25, positiveRate: 0, replyRateStaged: 10 });
    // the never-sent hook: sent-based rates NULL (read as "—"), staged rates present, totalSent 0.
    expect(rows[1]).toMatchObject({ hookId: 'post-funding-scale', totalSent: 0, replyRate: null, positiveRate: null, replyRateStaged: 0 });
  });

  it('getConversionByTier maps the same sent axis (total_sent + null rate → null)', async () => {
    h.state.rpcQueue = [{ data: [
      { tier: 'A', total_staged: 8, total_sent: 5, reply_count: 2, positive_count: 1, reply_rate: 40.0, positive_rate: 20.0, reply_rate_staged: 25.0, positive_rate_staged: 12.5 },
      { tier: 'B', total_staged: 4, total_sent: 0, reply_count: 0, positive_count: 0, reply_rate: null, positive_rate: null, reply_rate_staged: 0.0, positive_rate_staged: 0.0 },
    ], error: null }];
    const rows = await getConversionByTier(30);
    expect(h.state.rpcCalls[0]!.fn).toBe('gtm_conversion_by_tier');
    expect(rows[0]).toMatchObject({ tier: 'A', totalSent: 5, replyRate: 40, positiveRate: 20, replyRateStaged: 25 });
    expect(rows[1]).toMatchObject({ tier: 'B', totalSent: 0, replyRate: null, positiveRate: null });
  });
});

// countUnsentSocialDrafts: the channel-scoped LinkedIn-ignition prepared gate. Counts PREPARED drafts
// (send_status IN not_sent, approved_to_send) on ONE channel — so a linkedin-sent gesture on an X-only contact
// counts 0, and a card never approved (the real workflow) still counts its not_sent LinkedIn draft.
describe('countUnsentSocialDrafts — channel-scoped prepared gate (not_sent OR approved_to_send)', () => {
  it('filters .eq(channel) + send_status IN (not_sent, approved_to_send), NOT neq email', async () => {
    h.state.queue = [{ data: [{ id: 'd1' }, { id: 'd2' }], error: null }];
    expect(await countUnsentSocialDrafts('c1', 'linkedin')).toBe(2);
    const sel = h.state.chains[0]!;
    expect(hasCall(sel, 'eq', 'channel', 'linkedin')).toBe(true);
    expect(hasCall(sel, 'in', 'send_status', ['not_sent', 'approved_to_send'])).toBe(true);
    expect(sel.calls.some((c) => c[0] === 'neq')).toBe(false);
  });
});

// getActiveDraftsForContact: a contact-scoped active-draft reader (the mistake-coaching re-work edits
// ONLY the offending lead's drafts, no global fetch-then-filter that a busy board could paginate the target out of).
describe('getActiveDraftsForContact — contact-scoped, non-held, no cap', () => {
  it('filters by contact_id + excludes held; maps the embedded contact/account', async () => {
    h.state.queue = [{ data: [{ id: 'd1', contact_id: 'c1', channel: 'email', variant_id: 'v1', subject: 'Hi', body: 'B', review_status: 'pending', contacts: { full_name: 'Jordan', apollo_contact_id: 'a1', linear_issue_id: 'iss1', accounts: { company_name: 'Kestrel Pay' } } }], error: null }];
    const out = await getActiveDraftsForContact('c1');
    const sel = h.state.chains[0]!;
    expect(hasCall(sel, 'eq', 'contact_id', 'c1')).toBe(true);
    expect(hasCall(sel, 'neq', 'review_status', 'held')).toBe(true);
    expect(sel.calls.some((c) => c[0] === 'limit')).toBe(false); // no cap — a contact owns few drafts
    expect(out[0]).toMatchObject({ id: 'd1', contactId: 'c1', ticketId: 'iss1', company: 'Kestrel Pay', contactName: 'Jordan', channel: 'email', reviewStatus: 'pending' });
  });

  it('a missing review_status maps to the empty string (never undefined — GTM_PM_REVIEW_QUEUE leadContext relies on this)', async () => {
    h.state.queue = [{ data: [{ id: 'd1', contact_id: 'c1', channel: 'email', variant_id: 'v1', subject: 'Hi', body: 'B', contacts: {} }], error: null }];
    const out = await getActiveDraftsForContact('c1');
    expect(out[0]!.reviewStatus).toBe('');
  });
});

// GTM_PM_REVIEW_QUEUE — the compact per-ticket lead snapshot (company/contact/title/tier/channel) fed to
// planRequest's leadContext, resolved by the Linear issue id (not the contact uuid — the caller only has
// the ticket id).
describe('getContactCardContext — leadContext snapshot by linear_issue_id', () => {
  it('filters by linear_issue_id and maps the embedded account, including its trigger', async () => {
    h.state.queue = [{ data: { id: 'c1', full_name: 'Jordan', title: 'VP Marketing', tier: 'A', assigned_channel: 'email', accounts: { company_name: 'Kestrel Pay', trigger_signal: 'raised Series B' } }, error: null }];
    const out = await getContactCardContext('iss1');
    const sel = h.state.chains[0]!;
    expect(hasCall(sel, 'eq', 'linear_issue_id', 'iss1')).toBe(true);
    expect(out).toEqual({ id: 'c1', company: 'Kestrel Pay', contactName: 'Jordan', title: 'VP Marketing', tier: 'A', channel: 'email', trigger: 'raised Series B' });
  });

  it('no trigger on the account → trigger: null (not undefined)', async () => {
    h.state.queue = [{ data: { id: 'c1', full_name: 'Jordan', title: 'VP Marketing', tier: 'A', assigned_channel: 'email', accounts: { company_name: 'Kestrel Pay' } }, error: null }];
    const out = await getContactCardContext('iss1');
    expect(out?.trigger).toBeNull();
  });

  it('no matching contact → null (a standalone/non-lead ticket)', async () => {
    h.state.queue = [{ data: null, error: null }];
    expect(await getContactCardContext('iss_none')).toBeNull();
  });

  it('a DB error throws with a getContactCardContext prefix', async () => {
    h.state.queue = [{ data: null, error: { code: 'x', message: 'boom' } }];
    await expect(getContactCardContext('iss1')).rejects.toThrow(/getContactCardContext/);
  });
});

// The rolling-7d cap debit. The KEY idempotency contract the nightly rescan depends on:
// a duplicate gmail_draft_id (sent_emails_gmail_draft_uidx) must be a 23505 NO-OP, never a double-count or a throw.
describe('recordStagedEmail — per-draft cap debit, idempotent on the gmail_draft_id 23505', () => {
  it('inserts one sent_emails row and returns its id', async () => {
    h.state.queue = [{ data: { id: 'se1' }, error: null }];
    const r = await recordStagedEmail({ contact_id: 'c1', gmail_draft_id: 'g_1', status: 'staged' });
    expect(r).toEqual({ id: 'se1' });
    const chain = h.state.chains[0]!;
    expect(chain.table).toBe('sent_emails');
    expect(hasCall(chain, 'insert', { contact_id: 'c1', gmail_draft_id: 'g_1', status: 'staged' })).toBe(true);
  });

  it('a duplicate gmail_draft_id (23505) resolves to {id:null} — no double-count, no throw (rescan-safe)', async () => {
    h.state.queue = [{ data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } }];
    await expect(recordStagedEmail({ gmail_draft_id: 'g_dup', status: 'staged' })).resolves.toEqual({ id: null });
  });

  it('any other DB error throws with a recordStagedEmail prefix', async () => {
    h.state.queue = [{ data: null, error: { code: '23503', message: 'fk violation' } }];
    await expect(recordStagedEmail({ gmail_draft_id: 'g_2', status: 'staged' })).rejects.toThrow(/recordStagedEmail/);
  });
});

// Stop-on-reply: the thread is the universal reply key (no revealed work_email needed in Phase B).
describe('findContactByThreadId — attribute a reply to a contact via any of their staged drafts', () => {
  it('returns the owning contact_id; filters drafts by gmail_thread_id + non-null contact, limit 1', async () => {
    h.state.queue = [{ data: { contact_id: 'c1' }, error: null }];
    const id = await findContactByThreadId('thread_abc');
    expect(id).toBe('c1');
    const chain = h.state.chains[0]!;
    expect(chain.table).toBe('drafts');
    expect(hasCall(chain, 'eq', 'gmail_thread_id', 'thread_abc')).toBe(true);
    expect(hasCall(chain, 'not', 'contact_id', 'is', null)).toBe(true);
    expect(hasCall(chain, 'limit', 1)).toBe(true);
  });

  it('no draft on that thread → returns null', async () => {
    h.state.queue = [{ data: null, error: null }];
    expect(await findContactByThreadId('unknown')).toBeNull();
  });

  it('an empty threadId short-circuits to null and never queries (no false match on NULLs)', async () => {
    expect(await findContactByThreadId('')).toBeNull();
    expect(h.state.chains).toHaveLength(0);
  });

  it('throws with a findContactByThreadId prefix on a DB error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(findContactByThreadId('t')).rejects.toThrow(/findContactByThreadId/);
  });
});

// The follow-up staging recipient (Touch-1 already revealed + persisted it; no fresh reveal/spend).
describe('getContactWorkEmail — the persisted recipient for a follow-up', () => {
  it('returns the work_email for the contact', async () => {
    h.state.queue = [{ data: { work_email: 'jordan@northwind.example' }, error: null }];
    expect(await getContactWorkEmail('c1')).toBe('jordan@northwind.example');
    const chain = h.state.chains[0]!;
    expect(chain.table).toBe('contacts');
    expect(hasCall(chain, 'eq', 'id', 'c1')).toBe(true);
  });

  it('no row or no email → null (the scheduler HOLDS the touch)', async () => {
    h.state.queue = [{ data: null, error: null }];
    expect(await getContactWorkEmail('c1')).toBeNull();
  });

  it('throws with a getContactWorkEmail prefix on a DB error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(getContactWorkEmail('c1')).rejects.toThrow(/getContactWorkEmail/);
  });
});

// The per-day sub-cap: staging budget = the SMALLER of the rolling-7d headroom and the
// CALENDAR-day headroom. getEmailStagingBudget issues two count queries (7d-rolling, then since-00:00-UTC)
// and returns the min. (Calendar day, not rolling 24h, so the 07:00 follow-up cron isn't starved by
// yesterday afternoon's net-new — see the function doc.)
describe('getEmailStagingBudget — min(≤7d headroom, ≤per-day headroom)', () => {
  it('returns min(cap7 − count7, perDay − countToday); the per-day window binds tighter here', async () => {
    h.state.queue = [{ count: 6, error: null }, { count: 1, error: null }] as any; // 6 in 7d, 1 today
    expect(await getEmailStagingBudget(10, 2)).toBe(1); // min(10−6, 2−1) = min(4, 1) = 1
  });

  it('the per-day cap can be the binding constraint even with 7d room to spare', async () => {
    h.state.queue = [{ count: 2, error: null }, { count: 2, error: null }] as any; // tons of 7d room, day full
    expect(await getEmailStagingBudget(10, 2)).toBe(0); // min(8, 0) = 0 → staging holds
  });

  it('the 7d cap still binds when it is the smaller window', async () => {
    h.state.queue = [{ count: 10, error: null }, { count: 0, error: null }] as any; // 7d full, day empty
    expect(await getEmailStagingBudget(10, 2)).toBe(0); // min(0, 2) = 0
  });

  it('the per-day query restricts to staged+sent since the start of the UTC day', async () => {
    h.state.queue = [{ count: 0, error: null }, { count: 0, error: null }] as any;
    await getEmailStagingBudget(10, 2);
    const dayChain = h.state.chains[1]!; // second query = the calendar-day count
    expect(dayChain.table).toBe('sent_emails');
    expect(hasCall(dayChain, 'in', 'status', ['staged', 'sent'])).toBe(true);
    const gte = dayChain.calls.find((c) => c[0] === 'gte');
    expect(String(gte?.[2])).toMatch(/T00:00:00\.000Z$/); // since 00:00 UTC, not now−24h
  });

  it('propagates a 7d count-read error (caller fails closed)', async () => {
    h.state.queue = [{ count: null, error: { message: 'boom' } }, { count: 0, error: null }] as any;
    await expect(getEmailStagingBudget(10, 2)).rejects.toThrow(/getRollingEmailCount/);
  });

  it('fails closed if the calendar-day count query errors', async () => {
    h.state.queue = [{ count: 0, error: null }, { count: null, error: { message: 'day boom' } }] as any;
    await expect(getEmailStagingBudget(10, 2)).rejects.toThrow(/getEmailStagingBudget/);
  });

  it('returns NEGATIVE when over a cap (the contract callers hold on with <= 0)', async () => {
    h.state.queue = [{ count: 12, error: null }, { count: 0, error: null }] as any; // 12 staged in 7d vs cap 10
    expect(await getEmailStagingBudget(10, 2)).toBe(-2); // min(10−12, 2−0) = min(−2, 2) = −2
  });

  it('cap DISABLED (enabled=false, the default): returns the uncapped sentinel and issues NO query', async () => {
    // Even a queue that WOULD block (7d full) must be ignored — the short-circuit fires before any DB read,
    // so every caller's `budget <= 0` / `created >= budget` gate passes and nothing is ever held.
    h.state.queue = [{ count: 999, error: null }, { count: 999, error: null }] as any;
    expect(await getEmailStagingBudget(10, 2, false)).toBe(UNCAPPED_EMAIL_STAGING_BUDGET);
    expect(h.state.chains.length).toBe(0); // no round-trip taken
  });

  it('the sentinel is a large FINITE number (safe to seed getDueCampaigns .limit — Infinity is not)', () => {
    expect(Number.isFinite(UNCAPPED_EMAIL_STAGING_BUDGET)).toBe(true);
    expect(UNCAPPED_EMAIL_STAGING_BUDGET).toBeGreaterThan(1000);
  });
});

// The draft-id persist (CRITICAL — idempotency key) is split from the thread-id persist (BEST-EFFORT)
// so a missing/late gmail_thread_id column can never orphan an already-created Gmail draft.
describe('setDraftGmailDraftId — the critical idempotency-key persist (touches only gmail_draft_id)', () => {
  const updatePatch = () => h.state.chains[0]!.calls.find((c) => c[0] === 'update')![1] as Record<string, unknown>;

  it('updates only gmail_draft_id (never the gmail_thread_id column) on the matched row', async () => {
    await setDraftGmailDraftId('d1', 'g_1');
    expect(hasCall(h.state.chains[0]!, 'eq', 'id', 'd1')).toBe(true);
    const patch = updatePatch();
    expect(patch).toMatchObject({ gmail_draft_id: 'g_1' });
    expect('gmail_thread_id' in patch).toBe(false); // isolation: a missing 0012 column can't break this write
  });

  it('throws with a setDraftGmailDraftId prefix on a DB error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(setDraftGmailDraftId('d1', 'g_1')).rejects.toThrow(/setDraftGmailDraftId/);
  });
});

describe('setDraftGmailThreadId — the best-effort thread persist (the stop-on-reply key)', () => {
  const updatePatch = () => h.state.chains[0]!.calls.find((c) => c[0] === 'update')![1] as Record<string, unknown>;

  it('updates gmail_thread_id on the matched row', async () => {
    await setDraftGmailThreadId('d1', 'thread_abc');
    expect(hasCall(h.state.chains[0]!, 'eq', 'id', 'd1')).toBe(true);
    expect(updatePatch()).toMatchObject({ gmail_thread_id: 'thread_abc' });
  });

  it('throws with a setDraftGmailThreadId prefix on a DB error (caller swallows it as a gap)', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(setDraftGmailThreadId('d1', 't')).rejects.toThrow(/setDraftGmailThreadId/);
  });
});

// The draft identity is keyed on touch_number (0013), NOT is_followup, so Touch-2/3 are distinct rows
// instead of colliding on a (contact,channel,variant,is_followup) index. This pins the onConflict.
describe('upsertDraft — identity keyed on (contact_id, channel, variant_id, touch_number)', () => {
  it('upserts with the touch_number onConflict target and returns the row id + preserved gmail_draft_id', async () => {
    h.state.queue = [{ data: { id: 'd1', gmail_draft_id: null }, error: null }];
    const r = await upsertDraft({ contact_id: 'c1', channel: 'email', variant_id: 'v1', touch_number: 2, body: 'x' });
    expect(r).toEqual({ id: 'd1', gmailDraftId: null });
    const chain = h.state.chains[0]!;
    expect(chain.table).toBe('drafts');
    const upsertCall = chain.calls.find((c) => c[0] === 'upsert')!;
    expect(upsertCall[2]).toEqual({ onConflict: 'contact_id,channel,variant_id,touch_number' });
  });
});

// Ignition: the operator's MANUAL send starts/re-anchors the cadence clock, idempotent +
// monotonic so the nightly 7-day rescan can't rewind the clock or reopen a stopped sequence.
describe('igniteOrAnchorCampaign — start/re-anchor the cadence clock on a detected send', () => {
  const SENT = '2026-06-24T09:00:00Z';
  const DUE = '2026-06-30T09:00:00.000Z'; // SENT + 6 days
  const insertRow = () => h.state.chains.find((c) => c.calls.some((x) => x[0] === 'insert'))!.calls.find((x) => x[0] === 'insert')![1] as Record<string, unknown>;
  const updateRow = () => h.state.chains.find((c) => c.calls.some((x) => x[0] === 'update'))!.calls.find((x) => x[0] === 'update')![1] as Record<string, unknown>;

  // The insert path reads the contact's per-lead touchPlan; a null contact cadence falls back to the config
  // cadenceDays passed in. It also reads Touch-1's hook (drafts select) to seed hooks_used. Query order:
  // cs select(miss) → contacts select → drafts select(seedHooks) → insert.
  it('first send → INSERTs an active Touch-1 row with next_touch_due_at = sentAt + cadenceDays (contact has no per-lead plan)', async () => {
    h.state.queue = [{ data: null, error: null }, { data: null, error: null }, { data: null, error: null }, { data: { contact_id: 'c1' }, error: null }]; // cs select(miss), contacts select(none), drafts select(none), insert
    const r = await igniteOrAnchorCampaign({ contactId: 'c1', sentAt: SENT, cadenceDays: 6, maxTouches: 3, gmailThreadId: 't1' });
    expect(r).toEqual({ ignited: true, anchored: true, cadenceDays: 6 });
    expect(insertRow()).toMatchObject({
      contact_id: 'c1', status: 'active', touch_number: 1, max_touches: 3,
      last_touch_at: SENT, next_touch_due_at: DUE, gmail_thread_id: 't1', cadence_days: null,
    });
  });

  // The channel param: a LinkedIn ignition stamps channel='linkedin' on the inserted row; omitting it
  // defaults to 'email' (backward-compat for every existing email caller).
  it('channel:"linkedin" is stamped on the inserted campaign_state row', async () => {
    h.state.queue = [{ data: null, error: null }, { data: null, error: null }, { data: null, error: null }, { data: { contact_id: 'c1' }, error: null }];
    const r = await igniteOrAnchorCampaign({ contactId: 'c1', sentAt: SENT, cadenceDays: 6, maxTouches: 3, gmailThreadId: null, channel: 'linkedin' });
    expect(r).toEqual({ ignited: true, anchored: true, cadenceDays: 6 });
    expect(insertRow()).toMatchObject({ channel: 'linkedin', gmail_thread_id: null, status: 'active', touch_number: 1 });
  });

  it('backward-compat: no channel param → the inserted row is channel:"email"', async () => {
    h.state.queue = [{ data: null, error: null }, { data: null, error: null }, { data: null, error: null }, { data: { contact_id: 'c1' }, error: null }];
    await igniteOrAnchorCampaign({ contactId: 'c1', sentAt: SENT, cadenceDays: 6, maxTouches: 3, gmailThreadId: 't1' });
    expect(insertRow()).toMatchObject({ channel: 'email' });
  });

  it('the contact’s per-lead cadence + re-engage window drive the clock + are copied onto campaign_state', async () => {
    h.state.queue = [
      { data: null, error: null }, // campaign_state miss
      { data: { cadence_days: 10, max_touches: 2, touch_angles: ['a', 'b'], cadence_rationale: 'evergreen', re_engage_months: 2, re_engage_rationale: 'A-tier' }, error: null }, // contact touchPlan + re-engage window
      { data: null, error: null }, // drafts select (seedHooks) — no Touch-1 draft
      { data: { contact_id: 'c1' }, error: null }, // insert
    ];
    const r = await igniteOrAnchorCampaign({ contactId: 'c1', sentAt: SENT, cadenceDays: 6, maxTouches: 3 });
    expect(r).toEqual({ ignited: true, anchored: true, cadenceDays: 10 }); // per-lead, not the config 6
    expect(insertRow()).toMatchObject({
      max_touches: 2, // per-lead, not config 3
      next_touch_due_at: '2026-07-04T09:00:00.000Z', // SENT + 10d, not + 6d
      cadence_days: 10, touch_angles: ['a', 'b'], cadence_rationale: 'evergreen',
      re_engage_months: 2, re_engage_rationale: 'A-tier', // copied onto campaign_state at ignition
    });
  });

  // The hooks_used ledger is SEEDED at ignition with Touch-1's hook(s), so the first follow-up excludes them.
  // An empty seed ([]) would let the Drafter repeat Touch-1's hook on Touch-2.
  // The seedHooks drafts query returns an ARRAY (both A/B variants) — deduped + canonicalized into hooks_used.
  it('SEEDS hooks_used with BOTH Touch-1 A/B hooks (from the sent drafts), deduped + canonical, so Touch-2 excludes them', async () => {
    h.state.queue = [
      { data: null, error: null }, // campaign_state miss
      { data: { assigned_hook_id: 'new-leader' }, error: null }, // contacts select (carries assigned_hook_id)
      { data: [{ hook_id: 'new-leader' }, { hook_id: 'board-reporting' }, { hook_id: 'new-leader' }], error: null }, // drafts select (A/B + a dup)
      { data: { contact_id: 'c1' }, error: null }, // insert
    ];
    await igniteOrAnchorCampaign({ contactId: 'c1', sentAt: SENT, cadenceDays: 6, maxTouches: 3, gmailThreadId: 't1' });
    expect((insertRow().hooks_used as string[]).sort()).toEqual(['board-reporting', 'new-leader']); // both A/B, deduped
  });

  it('SEEDS hooks_used from the contact\'s assigned_hook_id when no Touch-1 draft is persisted (manual Touch-1)', async () => {
    h.state.queue = [
      { data: null, error: null }, // campaign_state miss
      { data: { assigned_hook_id: 'board-reporting' }, error: null }, // contacts select
      { data: [], error: null }, // drafts select (seedHooks) — no persisted draft
      { data: { contact_id: 'c1' }, error: null }, // insert
    ];
    await igniteOrAnchorCampaign({ contactId: 'c1', sentAt: SENT, cadenceDays: 6, maxTouches: 3 });
    expect(insertRow()).toMatchObject({ hooks_used: ['board-reporting'] });
  });

  it('SEEDS an EMPTY hooks_used when no draft AND no assigned hook exist (never blocks ignition)', async () => {
    h.state.queue = [
      { data: null, error: null }, // campaign_state miss
      { data: null, error: null }, // contacts select (no assigned hook)
      { data: [], error: null }, // drafts select (seedHooks)
      { data: { contact_id: 'c1' }, error: null }, // insert
    ];
    await igniteOrAnchorCampaign({ contactId: 'c1', sentAt: SENT, cadenceDays: 6, maxTouches: 3 });
    expect(insertRow()).toMatchObject({ hooks_used: [] });
  });

  it('a later, NEWER send on an active sequence re-anchors last_touch_at + next_touch_due_at (no new row)', async () => {
    h.state.queue = [{ data: { status: 'active', last_touch_at: '2026-06-18T09:00:00Z', cadence_days: null }, error: null }, { data: null, error: null }];
    const r = await igniteOrAnchorCampaign({ contactId: 'c1', sentAt: SENT, cadenceDays: 6, maxTouches: 3 });
    expect(r).toEqual({ ignited: false, anchored: true, cadenceDays: 6 });
    expect(updateRow()).toMatchObject({ last_touch_at: SENT, next_touch_due_at: DUE });
    expect(hasCall(h.state.chains[1]!, 'eq', 'status', 'active')).toBe(true); // guard against a concurrent stop
  });

  it('RE-IGNITION: a re-engaged campaign (touch_number=0) treats the first send as Touch-1 (bump + new thread)', async () => {
    h.state.queue = [{ data: { status: 'active', last_touch_at: null, cadence_days: null, touch_number: 0 }, error: null }, { data: null, error: null }];
    const r = await igniteOrAnchorCampaign({ contactId: 'c1', sentAt: SENT, cadenceDays: 6, maxTouches: 3, gmailThreadId: 't9' });
    expect(r).toEqual({ ignited: true, anchored: true, cadenceDays: 6 }); // ignited ⇒ the card moves Staged→In Sequence (a started sequence)
    expect(updateRow()).toMatchObject({ touch_number: 1, last_touch_at: SENT, next_touch_due_at: DUE, gmail_thread_id: 't9' });
  });

  it('a normal active re-anchor (touch_number≥1) does NOT bump touch_number', async () => {
    h.state.queue = [{ data: { status: 'active', last_touch_at: '2026-06-18T09:00:00Z', cadence_days: null, touch_number: 2 }, error: null }, { data: null, error: null }];
    await igniteOrAnchorCampaign({ contactId: 'c1', sentAt: SENT, cadenceDays: 6, maxTouches: 3 });
    expect(updateRow().touch_number).toBeUndefined(); // re-anchor leaves the touch axis alone
  });

  it('re-anchor uses the campaign’s OWN per-lead cadence (no contacts re-read)', async () => {
    h.state.queue = [{ data: { status: 'active', last_touch_at: '2026-06-18T09:00:00Z', cadence_days: 12 }, error: null }, { data: null, error: null }];
    const r = await igniteOrAnchorCampaign({ contactId: 'c1', sentAt: SENT, cadenceDays: 6, maxTouches: 3 });
    expect(r).toEqual({ ignited: false, anchored: true, cadenceDays: 12 });
    expect(updateRow()).toMatchObject({ next_touch_due_at: '2026-07-06T09:00:00.000Z' }); // SENT + 12d
    expect(h.state.chains).toHaveLength(2); // select + update only — the active re-anchor never reads contacts
  });

  it('a re-seen (not-newer) send is a no-op — NO update (idempotent on the 7-day rescan)', async () => {
    h.state.queue = [{ data: { status: 'active', last_touch_at: SENT, cadence_days: null }, error: null }];
    const r = await igniteOrAnchorCampaign({ contactId: 'c1', sentAt: SENT, cadenceDays: 6, maxTouches: 3 });
    expect(r).toEqual({ ignited: false, anchored: false, cadenceDays: 6 });
    expect(h.state.chains).toHaveLength(1); // select only — never rewinds the clock
  });

  it('a stopped/exhausted sequence is never reopened (no update)', async () => {
    h.state.queue = [{ data: { status: 'stopped_reply', last_touch_at: '2026-06-18T09:00:00Z', cadence_days: null }, error: null }];
    const r = await igniteOrAnchorCampaign({ contactId: 'c1', sentAt: SENT, cadenceDays: 6, maxTouches: 3 });
    expect(r).toEqual({ ignited: false, anchored: false, cadenceDays: 6 });
    expect(h.state.chains).toHaveLength(1);
  });

  it('a concurrent ignite (insert 23505) is a no-op, not a throw', async () => {
    h.state.queue = [{ data: null, error: null }, { data: null, error: null }, { data: null, error: null }, { data: null, error: { code: '23505', message: 'dup' } }]; // cs miss, contacts, drafts(seedHooks), insert 23505
    await expect(igniteOrAnchorCampaign({ contactId: 'c1', sentAt: SENT, cadenceDays: 6, maxTouches: 3 })).resolves.toEqual({ ignited: false, anchored: false, cadenceDays: 6 });
  });
});

// The due-query: active, due, oldest-first, with the contact/account context Touch-N needs,
// plus the safety gates (status=active in the DB; lifecycle-terminal + exhausted excluded in code).
describe('getDueCampaigns — due-query reader with safety gates', () => {
  const dueRow = (o: Record<string, unknown> = {}, contactO: Record<string, unknown> = {}) => ({
    contact_id: 'c1', channel: 'email', touch_number: 1, max_touches: 3, hooks_used: ['new-leader'],
    gmail_thread_id: 't1', next_touch_due_at: '2026-06-20T09:00:00Z',
    contacts: {
      apollo_contact_id: 'apc1', full_name: 'Jordan M.', title: 'VP Marketing', assigned_channel: 'email',
      assigned_hook_id: 'new-leader', do_not_contact: false, lifecycle_stage: 'sent',
      accounts: { company_name: 'Northwind Labs', trigger_signal: 'hired a new VP of Marketing', icp_fit_rationale: 'B2B software fit' },
      ...contactO,
    },
    ...o,
  });

  it('maps a due row to the flat shape and filters status=active + due + dnc=false, oldest-first', async () => {
    h.state.queue = [{ data: [dueRow()], error: null }];
    const due = await getDueCampaigns('2026-06-25T07:00:00Z', 5);
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({
      contactId: 'c1', touchNumber: 1, maxTouches: 3, hooksUsed: ['new-leader'], gmailThreadId: 't1',
      contact: { apolloContactId: 'apc1', fullName: 'Jordan M.', company: 'Northwind Labs', triggerSignal: 'hired a new VP of Marketing', icpFitRationale: 'B2B software fit' },
    });
    const chain = h.state.chains[0]!;
    expect(chain.table).toBe('campaign_state');
    expect(hasCall(chain, 'eq', 'status', 'active')).toBe(true);
    expect(hasCall(chain, 'lte', 'next_touch_due_at', '2026-06-25T07:00:00Z')).toBe(true);
    expect(hasCall(chain, 'eq', 'contacts.do_not_contact', false)).toBe(true);
    expect(hasCall(chain, 'order', 'next_touch_due_at', { ascending: true })).toBe(true);
    expect(hasCall(chain, 'limit', 5)).toBe(true);
  });

  it('excludes a contact whose lifecycle_stage is terminal (replied/won) — defense in depth vs a missed stop', async () => {
    h.state.queue = [{ data: [dueRow({}, { lifecycle_stage: 'replied' })], error: null }];
    expect(await getDueCampaigns('2026-06-25T07:00:00Z', 5)).toHaveLength(0);
  });

  it('INCLUDES a contact with NULL lifecycle_stage (not-yet-in-funnel is eligible)', async () => {
    h.state.queue = [{ data: [dueRow({}, { lifecycle_stage: null })], error: null }];
    const due = await getDueCampaigns('2026-06-25T07:00:00Z', 5);
    expect(due).toHaveLength(1);
    expect(due[0]!.lifecycleStage).toBeNull();
  });

  it('a contact with no account maps company/trigger/fit to null without throwing', async () => {
    h.state.queue = [{ data: [dueRow({}, { accounts: null })], error: null }];
    const due = await getDueCampaigns('2026-06-25T07:00:00Z', 5);
    expect(due[0]!.contact).toMatchObject({ company: null, triggerSignal: null, icpFitRationale: null });
  });

  it('excludes an exhausted sequence (touch_number >= max_touches)', async () => {
    h.state.queue = [{ data: [dueRow({ touch_number: 3, max_touches: 3 })], error: null }];
    expect(await getDueCampaigns('2026-06-25T07:00:00Z', 5)).toHaveLength(0);
  });

  it('handles a to-one embed returned as a single-element array (PostgREST variance)', async () => {
    const row = { ...dueRow(), contacts: [{ ...dueRow().contacts, accounts: [dueRow().contacts.accounts] }] };
    h.state.queue = [{ data: [row], error: null }];
    const due = await getDueCampaigns('2026-06-25T07:00:00Z', 5);
    expect(due[0]!.contact.company).toBe('Northwind Labs');
  });

  it('limit <= 0 short-circuits to [] without querying (no follow-up budget)', async () => {
    expect(await getDueCampaigns('2026-06-25T07:00:00Z', 0)).toEqual([]);
    expect(h.state.chains).toHaveLength(0);
  });
});

// The awaiting-send STALL reader. The four query predicates ARE the definition of "stalled
// follow-up"; pin each one + the JS mapping (the long doc-comment's correctness claim rests on them).
describe('getAwaitingSendStalls — stalled follow-ups (active + null due + staged past grace)', () => {
  const stallRow = (o: Record<string, unknown> = {}, contactO: Record<string, unknown> = {}) => ({
    contact_id: 'c1', touch_number: 2, max_touches: 3, updated_at: '2026-06-20T06:00:00Z',
    contacts: { full_name: 'Jordan M.', linear_issue_id: 'iss_1', do_not_contact: false, ...contactO },
    ...o,
  });

  it('maps a row to the flat AwaitingSendStall shape and applies the four defining predicates', async () => {
    h.state.queue = [{ data: [stallRow()], error: null }];
    const stalls = await getAwaitingSendStalls('2026-06-23T06:00:00Z');
    expect(stalls).toHaveLength(1);
    expect(stalls[0]).toMatchObject({ contactId: 'c1', linearIssueId: 'iss_1', touchNumber: 2, maxTouches: 3, stagedAt: '2026-06-20T06:00:00Z', fullName: 'Jordan M.' });
    const chain = h.state.chains[0]!;
    expect(chain.table).toBe('campaign_state');
    expect(hasCall(chain, 'eq', 'status', 'active')).toBe(true); // only live sequences
    expect(hasCall(chain, 'is', 'next_touch_due_at', null)).toBe(true); // a follow-up was staged (clock cleared)
    expect(hasCall(chain, 'gte', 'touch_number', 1)).toBe(true); // exclude the re-engage transient (touch 0)
    expect(hasCall(chain, 'lt', 'updated_at', '2026-06-23T06:00:00Z')).toBe(true); // staged past the grace
    expect(hasCall(chain, 'eq', 'contacts.do_not_contact', false)).toBe(true); // never a DNC contact
  });

  it('maps a contact with no Linear ticket to linearIssueId=null (drives the sweep skip + the carded brief count)', async () => {
    h.state.queue = [{ data: [stallRow({}, { linear_issue_id: null })], error: null }];
    const stalls = await getAwaitingSendStalls('2026-06-23T06:00:00Z');
    expect(stalls[0]!.linearIssueId).toBeNull();
  });

  it('handles a to-one contacts embed returned as a single-element array (PostgREST variance)', async () => {
    h.state.queue = [{ data: [{ ...stallRow(), contacts: [stallRow().contacts] }], error: null }];
    const stalls = await getAwaitingSendStalls('2026-06-23T06:00:00Z');
    expect(stalls[0]!.fullName).toBe('Jordan M.'); // embedOne unwrapped the array
    expect(stalls[0]!.linearIssueId).toBe('iss_1');
  });
});

// The exhaustion-disposition detector. The query predicates ARE "final touch sent + cadence elapsed";
// pin each + the JS touch>=max filter + the lifecycle/embed mapping (it's the complement of getDueCampaigns).
describe('getCampaignsAwaitingDisposition — exhausted-and-elapsed reader', () => {
  const dispRow = (o: Record<string, unknown> = {}, contactO: Record<string, unknown> = {}) => ({
    contact_id: 'c1', touch_number: 3, max_touches: 3, next_touch_due_at: '2026-06-20T09:00:00Z',
    re_engage_months: 2, re_engage_rationale: 'A-tier, fast-moving buyer',
    contacts: {
      full_name: 'Jordan M.', tier: 'A', linear_issue_id: 'iss_1', do_not_contact: false, lifecycle_stage: 'sent',
      accounts: { company_name: 'Northwind Labs' },
      ...contactO,
    },
    ...o,
  });

  it('maps the final-touch-sent row to the flat shape and applies status=active + due + dnc predicates', async () => {
    h.state.queue = [{ data: [dispRow()], error: null }];
    const out = await getCampaignsAwaitingDisposition('2026-06-26T07:00:00Z');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ contactId: 'c1', linearIssueId: 'iss_1', touchNumber: 3, maxTouches: 3, tier: 'A', account: 'Northwind Labs', reEngageMonths: 2, reEngageRationale: 'A-tier, fast-moving buyer' });
    const chain = h.state.chains[0]!;
    expect(chain.table).toBe('campaign_state');
    expect(hasCall(chain, 'eq', 'status', 'active')).toBe(true); // the final touch stays active until the disposition sweep
    expect(hasCall(chain, 'lte', 'next_touch_due_at', '2026-06-26T07:00:00Z')).toBe(true); // sent + cadence elapsed
    expect(hasCall(chain, 'eq', 'contacts.do_not_contact', false)).toBe(true);
  });

  it('EXCLUDES a non-final touch (touch_number < max_touches) — that row belongs to getDueCampaigns', async () => {
    h.state.queue = [{ data: [dispRow({ touch_number: 2, max_touches: 3 })], error: null }];
    expect(await getCampaignsAwaitingDisposition('2026-06-26T07:00:00Z')).toHaveLength(0);
  });

  it('EXCLUDES a replied/won contact (terminal lifecycle) — defense in depth vs a missed stop', async () => {
    h.state.queue = [{ data: [dispRow({}, { lifecycle_stage: 'replied' })], error: null }];
    expect(await getCampaignsAwaitingDisposition('2026-06-26T07:00:00Z')).toHaveLength(0);
  });

  it('maps a null tier / no account / no card without throwing', async () => {
    h.state.queue = [{ data: [dispRow({ re_engage_months: null }, { tier: null, linear_issue_id: null, accounts: null })], error: null }];
    const out = await getCampaignsAwaitingDisposition('2026-06-26T07:00:00Z');
    expect(out[0]).toMatchObject({ tier: null, account: null, linearIssueId: null, reEngageMonths: null });
  });

  it('handles a to-one embed returned as a single-element array (PostgREST variance)', async () => {
    const row = { ...dispRow(), contacts: [{ ...dispRow().contacts, accounts: [dispRow().contacts.accounts] }] };
    h.state.queue = [{ data: [row], error: null }];
    const out = await getCampaignsAwaitingDisposition('2026-06-26T07:00:00Z');
    expect(out[0]!.account).toBe('Northwind Labs');
  });
});

// The surfacing idempotency barrier: a CAS flip active → needs_disposition, guarded so it fires once.
describe('markCampaignNeedsDisposition — the surfacing CAS', () => {
  const updateRow = () => h.state.chains[0]!.calls.find((c) => c[0] === 'update')![1] as Record<string, unknown>;

  it('flips active → needs_disposition guarded on (touch_number=from AND status=active), returns 1', async () => {
    h.state.queue = [{ data: [{ contact_id: 'c1' }], error: null }];
    const n = await markCampaignNeedsDisposition('c1', 3);
    expect(n).toBe(1);
    expect(updateRow()).toMatchObject({ status: 'needs_disposition' });
    expect(hasCall(h.state.chains[0]!, 'eq', 'touch_number', 3)).toBe(true);
    expect(hasCall(h.state.chains[0]!, 'eq', 'status', 'active')).toBe(true);
  });

  it('a CAS miss (already surfaced, or a reply stopped it first) → 0 rows: no duplicate comment', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await markCampaignNeedsDisposition('c1', 3)).toBe(0);
  });
});

// The disposition enactment CAS (guarded on status='needs_disposition' so a gesture + the grace
// can't double-enact) + the two readers that feed it.
describe('resolveDisposition — the enactment CAS', () => {
  const updateRow = () => h.state.chains[0]!.calls.find((c) => c[0] === 'update')![1] as Record<string, unknown>;

  it('CLOSE → closed_no_response + disposition=close + null clock, guarded on status=needs_disposition', async () => {
    h.state.queue = [{ data: [{ contact_id: 'c1' }], error: null }];
    const n = await resolveDisposition({ contactId: 'c1', kind: 'close' });
    expect(n).toBe(1);
    expect(updateRow()).toMatchObject({ status: 'closed_no_response', disposition: 'close', re_engage_at: null });
    expect(hasCall(h.state.chains[0]!, 'eq', 'status', 'needs_disposition')).toBe(true); // CAS barrier
  });

  it('TIMEOUT → timeout + disposition=timeout + the re_engage_at clock + months', async () => {
    h.state.queue = [{ data: [{ contact_id: 'c1' }], error: null }];
    await resolveDisposition({ contactId: 'c1', kind: 'timeout', reEngageAtIso: '2026-08-25T00:00:00Z', reEngageMonths: 2 });
    expect(updateRow()).toMatchObject({ status: 'timeout', disposition: 'timeout', re_engage_at: '2026-08-25T00:00:00Z', re_engage_months: 2 });
  });

  it('MULTI-THREAD → multithread_spawned + disposition=multithread + null clock (old card terminal), guarded on needs_disposition', async () => {
    h.state.queue = [{ data: [{ contact_id: 'c1' }], error: null }];
    const n = await resolveDisposition({ contactId: 'c1', kind: 'multithread' });
    expect(n).toBe(1);
    expect(updateRow()).toMatchObject({ status: 'multithread_spawned', disposition: 'multithread', re_engage_at: null });
    expect(updateRow()).not.toHaveProperty('spawned_contact_id'); // stays null = "recycle pending source" (set later by the recycle phase)
    expect(hasCall(h.state.chains[0]!, 'eq', 'status', 'needs_disposition')).toBe(true); // CAS barrier
  });

  it('a CAS miss (already resolved, or the grace beat the gesture) → 0 rows: no double-enact', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await resolveDisposition({ contactId: 'c1', kind: 'close' })).toBe(0);
  });
});

describe('getDispositionContext — the gesture-path context reader', () => {
  it('maps the campaign + contact tier + account + card + surfacing time to the flat shape', async () => {
    h.state.queue = [{ data: { contact_id: 'c1', status: 'needs_disposition', re_engage_months: 2, updated_at: '2026-06-25T00:00:00Z', contacts: { tier: 'A', linear_issue_id: 'iss_1', accounts: { company_name: 'Northwind Labs' } } }, error: null }];
    const ctx = await getDispositionContext('c1');
    // surfacedAtIso is updated_at at the needs_disposition flip, so the gesture pass can anchor to the cycle
    expect(ctx).toMatchObject({ contactId: 'c1', status: 'needs_disposition', tier: 'A', reEngageMonths: 2, account: 'Northwind Labs', linearIssueId: 'iss_1', surfacedAtIso: '2026-06-25T00:00:00Z' });
  });

  it('returns null when the contact has no campaign row', async () => {
    h.state.queue = [{ data: null, error: null }];
    expect(await getDispositionContext('c1')).toBeNull();
  });
});

describe('getCampaignsNeedingGrace — the 7-day auto-grace reader', () => {
  const graceRow = (o: Record<string, unknown> = {}, contactO: Record<string, unknown> = {}) => ({
    contact_id: 'c1', status: 'needs_disposition', re_engage_months: 1,
    contacts: { tier: 'A', linear_issue_id: 'iss_1', do_not_contact: false, lifecycle_stage: 'sent', accounts: { company_name: 'Northwind Labs' }, ...contactO },
    ...o,
  });

  it('maps a stale needs_disposition row + applies the status/updated_at/dnc predicates', async () => {
    h.state.queue = [{ data: [graceRow()], error: null }];
    const out = await getCampaignsNeedingGrace('2026-07-03T00:00:00Z');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ contactId: 'c1', tier: 'A', reEngageMonths: 1, account: 'Northwind Labs', linearIssueId: 'iss_1' });
    const chain = h.state.chains[0]!;
    expect(hasCall(chain, 'eq', 'status', 'needs_disposition')).toBe(true);
    expect(hasCall(chain, 'lt', 'updated_at', '2026-07-03T00:00:00Z')).toBe(true); // surfaced > grace ago
    expect(hasCall(chain, 'eq', 'contacts.do_not_contact', false)).toBe(true);
  });

  it('EXCLUDES a contact who replied/won after surfacing (terminal lifecycle) — never auto-close a late win', async () => {
    h.state.queue = [{ data: [graceRow({}, { lifecycle_stage: 'positive' })], error: null }];
    expect(await getCampaignsNeedingGrace('2026-07-03T00:00:00Z')).toHaveLength(0);
  });
});

// The timeout re-engage DB layer: the due-query, the reset CAS, the close CAS.
describe('getTimeoutCampaignsDue — the re-engage due-query', () => {
  const tRow = (o: Record<string, unknown> = {}, contactO: Record<string, unknown> = {}) => ({
    contact_id: 'c1', hooks_used: ['new-leader'], re_engage_count: 0,
    contacts: { apollo_contact_id: 'apc1', full_name: 'Jordan M.', title: 'VP Marketing', tier: 'A', linkedin_url: 'https://linkedin.com/in/jordan-example', linear_issue_id: 'iss_1', do_not_contact: false, lifecycle_stage: 'sent', accounts: { company_name: 'Northwind Labs', domain: 'northwind.example', vertical: 'b2b software', trigger_signal: 'hired a new VP of Marketing', icp_fit_rationale: 'B2B software fit' }, ...contactO },
    ...o,
  });

  it('maps a parked sequence whose re_engage_at fired, guarded on status=timeout + dnc=false', async () => {
    h.state.queue = [{ data: [tRow()], error: null }];
    const due = await getTimeoutCampaignsDue('2026-09-01T00:00:00Z');
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({ contactId: 'c1', apolloContactId: 'apc1', fullName: 'Jordan M.', title: 'VP Marketing', tier: 'A', linkedinUrl: 'https://linkedin.com/in/jordan-example', reEngageCount: 0, hooksUsed: ['new-leader'], linearIssueId: 'iss_1', lifecycleStage: 'sent' });
    expect(due[0]!.account).toMatchObject({ companyName: 'Northwind Labs', domain: 'northwind.example', triggerSignal: 'hired a new VP of Marketing' });
    const chain = h.state.chains[0]!;
    expect(hasCall(chain, 'eq', 'status', 'timeout')).toBe(true);
    expect(hasCall(chain, 'lte', 're_engage_at', '2026-09-01T00:00:00Z')).toBe(true); // the cool-down elapsed
    expect(hasCall(chain, 'eq', 'contacts.do_not_contact', false)).toBe(true);
  });

  it('surfaces a replied/won contact (the caller closes it) + handles a null account', async () => {
    h.state.queue = [{ data: [tRow({}, { lifecycle_stage: 'replied', accounts: null })], error: null }];
    const due = await getTimeoutCampaignsDue('2026-09-01T00:00:00Z');
    expect(due[0]).toMatchObject({ lifecycleStage: 'replied', account: null }); // not silently dropped
  });
});

describe('reEngageReset — the re-qualify reset CAS', () => {
  const updateRow = () => h.state.chains[0]!.calls.find((c) => c[0] === 'update')![1] as Record<string, unknown>;

  it('resets to active + touch_number=0 + cleared clock/thread, increments the guard, guarded on status=timeout', async () => {
    h.state.queue = [{ data: [{ contact_id: 'c1' }], error: null }];
    const n = await reEngageReset('c1', 1);
    expect(n).toBe(1);
    expect(updateRow()).toMatchObject({ status: 'active', touch_number: 0, next_touch_due_at: null, last_touch_at: null, gmail_thread_id: null, disposition: null, re_engage_at: null, re_engage_count: 1 });
    expect(hasCall(h.state.chains[0]!, 'eq', 'status', 'timeout')).toBe(true); // CAS barrier
  });

  it('a CAS miss (a concurrent run already reset it) → 0 rows', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await reEngageReset('c1', 1)).toBe(0);
  });
});

describe('closeReEngageCampaign — the re-engage close CAS', () => {
  const updateRow = () => h.state.chains[0]!.calls.find((c) => c[0] === 'update')![1] as Record<string, unknown>;

  it('closes from the parked state → closed_no_response + disposition=close, guarded on status=timeout', async () => {
    h.state.queue = [{ data: [{ contact_id: 'c1' }], error: null }];
    expect(await closeReEngageCampaign('c1')).toBe(1);
    expect(updateRow()).toMatchObject({ status: 'closed_no_response', disposition: 'close', re_engage_at: null });
    expect(hasCall(h.state.chains[0]!, 'eq', 'status', 'timeout')).toBe(true);
  });

  it('a CAS miss (a concurrent reset won) → 0 rows', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await closeReEngageCampaign('c1')).toBe(0);
  });
});

// DEFER a due timeout re-engage the AE omitted from its output, instead of irreversibly closing it.
describe('deferReEngage — re-park a due timeout forward', () => {
  const updateRow = () => h.state.chains[0]!.calls.find((c) => c[0] === 'update')![1] as Record<string, unknown>;

  it('bumps re_engage_at forward, guarded on status=timeout, WITHOUT touching re_engage_count or the status', async () => {
    h.state.queue = [{ data: [{ contact_id: 'c1' }], error: null }];
    expect(await deferReEngage('c1', '2026-08-25T00:00:00Z')).toBe(1);
    expect(updateRow()).toMatchObject({ re_engage_at: '2026-08-25T00:00:00Z' });
    expect(updateRow()).not.toHaveProperty('re_engage_count'); // no attempt consumed
    expect(updateRow()).not.toHaveProperty('status'); // stays parked in timeout
    expect(hasCall(h.state.chains[0]!, 'eq', 'status', 'timeout')).toBe(true); // CAS — only a still-parked row
  });

  it('a CAS miss (a concurrent reset/close won) → 0 rows', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await deferReEngage('c1', '2026-08-25T00:00:00Z')).toBe(0);
  });

  it('throws with a deferReEngage prefix on error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(deferReEngage('c1', '2026-08-25T00:00:00Z')).rejects.toThrow(/deferReEngage/);
  });
});

// Detect + re-park a re-engage reset stranded by a CRASH. The campaign-row signature
// (active + touch_number=0 + null clock + aged) is ALSO the normal awaiting-manual-send state of a successfully
// materialized re-engage (Phase B sends are manual), so the reader additionally requires NO touch_number=1 draft
// row touched at-or-after the reset (the per-lead persist upserts the fresh Touch-1 over the 0013 identity,
// refreshing drafts.updated_at). Stranded ⇔ signature AND no materialization evidence.
describe('getStrandedReEngageResets — the crash-stranding detector', () => {
  // The reset happened 2026-06-20 06:00 (campaign updated_at); beforeIso puts it well past the age bound.
  const campaignRow = (o: Record<string, unknown> = {}) => ({
    contact_id: 'c1', re_engage_count: 1, updated_at: '2026-06-20T06:00:00.000Z',
    contacts: { do_not_contact: false }, ...o,
  });

  it('a TRUE CRASH (no Touch-1 draft row at all since the reset) is returned; both queries correctly filtered', async () => {
    h.state.queue = [
      { data: [campaignRow()], error: null }, // signature candidates
      { data: [], error: null }, // no touch_number=1 rows — the run died before the per-lead persist
    ];
    const out = await getStrandedReEngageResets('2026-06-22T00:00:00Z');
    expect(out).toEqual([{ contactId: 'c1', reEngageCount: 1 }]);
    const [camp, drafts] = h.state.chains;
    expect(camp!.table).toBe('campaign_state');
    expect(hasCall(camp!, 'eq', 'status', 'active')).toBe(true);
    expect(hasCall(camp!, 'eq', 'touch_number', 0)).toBe(true); // the pre-ignition sentinel
    expect(hasCall(camp!, 'is', 'next_touch_due_at', null)).toBe(true); // never re-anchored
    expect(hasCall(camp!, 'lt', 'updated_at', '2026-06-22T00:00:00Z')).toBe(true); // older than the age bound
    expect(hasCall(camp!, 'eq', 'contacts.do_not_contact', false)).toBe(true);
    // the materialization check: bounded to the candidate ids, Touch-1 rows only…
    expect(drafts!.table).toBe('drafts');
    expect(hasCall(drafts!, 'in', 'contact_id', ['c1'])).toBe(true);
    expect(hasCall(drafts!, 'eq', 'touch_number', 1)).toBe(true);
    // …and deliberately does NOT narrow by review/send status — a held or staged-but-unsent draft is an
    // operator-visible decision state, not a crash (the explicit middle-state choice).
    expect(drafts!.calls.some((c) => c[1] === 'review_status' || c[1] === 'send_status')).toBe(false);
  });

  it('FALSE-POSITIVE LOCK: a materialized-but-unsent re-engage (fresh Touch-1 row updated after the reset, gmail_draft_id set) aged 3+ days is NOT returned', async () => {
    h.state.queue = [
      { data: [campaignRow()], error: null }, // reset 06-20, still pre-ignition on 06-23 (the operator hasn't sent)
      { data: [{ contact_id: 'c1', updated_at: '2026-06-20T06:15:00.000Z', gmail_draft_id: 'gd_1' }], error: null }, // persisted+staged the same nightly
    ];
    expect(await getStrandedReEngageResets('2026-06-23T00:00:00Z')).toEqual([]); // awaiting the manual send — NOT stranded
  });

  it('a crash with only PRIOR-CYCLE Touch-1 rows (touched BEFORE the reset) is still returned — old rows never mask a crash', async () => {
    h.state.queue = [
      { data: [campaignRow()], error: null }, // reset 06-20
      { data: [{ contact_id: 'c1', updated_at: '2026-04-01T00:00:00.000Z' }], error: null }, // cycle-1's sent Touch-1, months old
    ];
    expect(await getStrandedReEngageResets('2026-06-22T00:00:00Z')).toEqual([{ contactId: 'c1', reEngageCount: 1 }]);
  });

  it('MIXED: of two aged candidates, only the truly-crashed one is returned', async () => {
    h.state.queue = [
      { data: [campaignRow(), campaignRow({ contact_id: 'c2', re_engage_count: 0, updated_at: '2026-06-19T06:00:00.000Z' })], error: null },
      { data: [{ contact_id: 'c1', updated_at: '2026-06-20T06:15:00.000Z' }], error: null }, // c1 materialized; c2 left no row-touch
    ];
    expect(await getStrandedReEngageResets('2026-06-22T00:00:00Z')).toEqual([{ contactId: 'c2', reEngageCount: 0 }]);
  });

  it('no signature candidates → empty, and the drafts query is never issued', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await getStrandedReEngageResets('2026-06-22T00:00:00Z')).toEqual([]);
    expect(h.state.chains).toHaveLength(1); // campaign query only
  });

  it('throws with a (campaign) prefix on a signature-query error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(getStrandedReEngageResets('2026-06-22T00:00:00Z')).rejects.toThrow(/getStrandedReEngageResets\(campaign\)/);
  });

  it('throws with a (drafts) prefix on a materialization-query error', async () => {
    h.state.queue = [
      { data: [campaignRow()], error: null },
      { data: null, error: { message: 'boom' } },
    ];
    await expect(getStrandedReEngageResets('2026-06-22T00:00:00Z')).rejects.toThrow(/getStrandedReEngageResets\(drafts\)/);
  });
});

describe('reparkStrandedReEngage — re-park a stranded reset back to timeout', () => {
  const updateRow = () => h.state.chains[0]!.calls.find((c) => c[0] === 'update')![1] as Record<string, unknown>;

  it('reverts to timeout + re_engage_at=now, PRESERVING re_engage_count; CAS-guarded on active AND touch_number=0', async () => {
    h.state.queue = [{ data: [{ contact_id: 'c1' }], error: null }];
    expect(await reparkStrandedReEngage('c1', '2026-06-23T00:00:00Z', 2)).toBe(1);
    expect(updateRow()).toMatchObject({ status: 'timeout', disposition: 'timeout', re_engage_at: '2026-06-23T00:00:00Z', re_engage_count: 2 });
    // BOTH CAS guards — never clobber a live sequence that raced to touch_number>=1
    expect(hasCall(h.state.chains[0]!, 'eq', 'status', 'active')).toBe(true);
    expect(hasCall(h.state.chains[0]!, 'eq', 'touch_number', 0)).toBe(true);
  });

  it('a CAS miss (a live touch raced past to touch_number>=1, or a concurrent run) → 0 rows', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await reparkStrandedReEngage('c1', '2026-06-23T00:00:00Z', 2)).toBe(0);
  });

  it('throws with a reparkStrandedReEngage prefix on error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(reparkStrandedReEngage('c1', '2026-06-23T00:00:00Z', 2)).rejects.toThrow(/reparkStrandedReEngage/);
  });
});

// The recycle DB layer: the pending-scan (gesture + flag-gated auto-fire), the account
// cap/exclusion read, the spawned-link CAS (sibling uuid OR self-sentinel), and the gesture-no-seat degrade CAS.
describe('getRecyclePendingCampaigns — the recycle pending-scan', () => {
  const recRow = (o: Record<string, unknown> = {}, contactO: Record<string, unknown> = {}) => ({
    contact_id: 'old1', status: 'multithread_spawned', re_engage_months: 2,
    contacts: { apollo_contact_id: 'apc_old', account_id: 'acct1', title: 'VP', tier: 'B', linear_issue_id: 'iss_1', do_not_contact: false, lifecycle_stage: 'sent', accounts: { company_name: 'Northwind Labs', domain: 'northwind.example', vertical: 'b2b software', account_identity: 'northwind.example', trigger_signal: 'old', icp_fit_rationale: 'fit' }, ...contactO },
    ...o,
  });

  it('autoFire ON → reads BOTH sources (multithread_spawned any-tier + closed_no_response A-tier), gated on spawned_contact_id IS NULL', async () => {
    h.state.queue = [
      { data: [recRow()], error: null }, // gesture
      { data: [recRow({ contact_id: 'old2', status: 'closed_no_response' }, { tier: 'A' })], error: null }, // auto-fire
    ];
    const out = await getRecyclePendingCampaigns(true);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ contactId: 'old1', status: 'multithread_spawned', accountId: 'acct1', tier: 'B', title: 'VP', linearIssueId: 'iss_1', reEngageMonths: 2 });
    expect(out[0]!.account).toMatchObject({ companyName: 'Northwind Labs', domain: 'northwind.example', accountIdentity: 'northwind.example', triggerSignal: 'old' });
    expect(out[1]).toMatchObject({ contactId: 'old2', status: 'closed_no_response' });
    // gesture query (chain 0)
    expect(hasCall(h.state.chains[0]!, 'eq', 'status', 'multithread_spawned')).toBe(true);
    expect(hasCall(h.state.chains[0]!, 'is', 'spawned_contact_id', null)).toBe(true);
    expect(hasCall(h.state.chains[0]!, 'eq', 'contacts.do_not_contact', false)).toBe(true);
    // auto-fire query (chain 1)
    expect(hasCall(h.state.chains[1]!, 'eq', 'status', 'closed_no_response')).toBe(true);
    expect(hasCall(h.state.chains[1]!, 'eq', 'contacts.tier', 'A')).toBe(true);
    expect(hasCall(h.state.chains[1]!, 'is', 'spawned_contact_id', null)).toBe(true);
    expect(hasCall(h.state.chains[1]!, 'eq', 'contacts.do_not_contact', false)).toBe(true); // the DNC guard is on BOTH queries
  });

  it('autoFire OFF → reads ONLY the gesture source (no auto-fire query at all)', async () => {
    h.state.queue = [{ data: [recRow()], error: null }];
    const out = await getRecyclePendingCampaigns(false);
    expect(out).toHaveLength(1);
    expect(h.state.chains).toHaveLength(1); // the auto-fire query never ran
  });

  it('EXCLUDES a contact who replied/won after the close (terminal lifecycle) — never recycle a late win', async () => {
    h.state.queue = [{ data: [recRow({}, { lifecycle_stage: 'positive' })], error: null }];
    expect(await getRecyclePendingCampaigns(false)).toHaveLength(0);
  });
});

describe('getAccountCampaignContacts — the account cap + exclusion read', () => {
  it('maps every campaign_state contact at the account (for the cap count + the exclusion ids)', async () => {
    h.state.queue = [{ data: [{ contact_id: 'c1', contacts: { apollo_contact_id: 'apc1' } }, { contact_id: 'c2', contacts: { apollo_contact_id: 'apc2' } }], error: null }];
    const out = await getAccountCampaignContacts('acct1');
    expect(out).toEqual([{ contactId: 'c1', apolloContactId: 'apc1' }, { contactId: 'c2', apolloContactId: 'apc2' }]);
    expect(hasCall(h.state.chains[0]!, 'eq', 'contacts.account_id', 'acct1')).toBe(true);
  });
});

describe('getBenchContactsForAccount — GTM_RECYCLE_BENCH_FIRST bench lookup, best-first', () => {
  it('filters on account_id + status=bench + do_not_contact=false + email_bounced_at IS NULL, orders score DESC, maps every field', async () => {
    h.state.queue = [
      {
        data: [
          { id: 'c1', apollo_contact_id: 'apc1', full_name: 'Pat L.', title: 'VP Revenue Operations', seniority: 'vp', linkedin_url: 'https://linkedin.com/in/pat-example', score: 78, insights: ['insight one'], sources: [{ label: 'src', url: 'https://example.com/source' }] },
        ],
        error: null,
      },
    ];
    const out = await getBenchContactsForAccount('acct1');
    expect(out).toEqual([
      { contactId: 'c1', apolloContactId: 'apc1', fullName: 'Pat L.', title: 'VP Revenue Operations', seniority: 'vp', linkedinUrl: 'https://linkedin.com/in/pat-example', score: 78, insights: ['insight one'], sources: [{ label: 'src', url: 'https://example.com/source' }] },
    ]);
    expect(hasCall(h.state.chains[0]!, 'eq', 'account_id', 'acct1')).toBe(true);
    expect(hasCall(h.state.chains[0]!, 'eq', 'status', 'bench')).toBe(true);
    expect(hasCall(h.state.chains[0]!, 'eq', 'do_not_contact', false)).toBe(true);
    expect(hasCall(h.state.chains[0]!, 'is', 'email_bounced_at', null)).toBe(true);
    expect(hasCall(h.state.chains[0]!, 'order', 'score', { ascending: false, nullsFirst: false })).toBe(true);
  });

  it('defaults null/missing jsonb + text fields to [] / null, never throws on a sparse row', async () => {
    h.state.queue = [{ data: [{ id: 'c1', apollo_contact_id: null, full_name: null, title: null, seniority: null, linkedin_url: null, score: null, insights: null, sources: null }], error: null }];
    const out = await getBenchContactsForAccount('acct1');
    expect(out).toEqual([{ contactId: 'c1', apolloContactId: null, fullName: '', title: null, seniority: null, linkedinUrl: null, score: null, insights: [], sources: [] }]);
  });

  it('empty bench roster → []', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await getBenchContactsForAccount('acct1')).toEqual([]);
  });

  it('throws with a getBenchContactsForAccount prefix on error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(getBenchContactsForAccount('acct1')).rejects.toThrow(/getBenchContactsForAccount/);
  });
});

describe('setSpawnedContactId — the recycle idempotency CAS', () => {
  const updateRow = () => h.state.chains[0]!.calls.find((c) => c[0] === 'update')![1] as Record<string, unknown>;
  it('stamps spawned_contact_id guarded on spawned_contact_id IS NULL, returns 1 (a real sibling uuid)', async () => {
    h.state.queue = [{ data: [{ contact_id: 'old1' }], error: null }];
    expect(await setSpawnedContactId('old1', 'new_uuid')).toBe(1);
    expect(updateRow()).toMatchObject({ spawned_contact_id: 'new_uuid' });
    expect(hasCall(h.state.chains[0]!, 'is', 'spawned_contact_id', null)).toBe(true); // CAS barrier
  });
  it('the self-sentinel (no/over-cap seat) is just spawnedContactId = the row’s own id', async () => {
    h.state.queue = [{ data: [{ contact_id: 'old1' }], error: null }];
    await setSpawnedContactId('old1', 'old1');
    expect(updateRow()).toMatchObject({ spawned_contact_id: 'old1' });
  });
  it('a CAS miss (a concurrent recycle already stamped it) → 0', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await setSpawnedContactId('old1', 'new_uuid')).toBe(0);
  });
});

describe('degradeRecycleToTimeout — gesture-no-seat degrade CAS', () => {
  const updateRow = () => h.state.chains[0]!.calls.find((c) => c[0] === 'update')![1] as Record<string, unknown>;
  it('flips multithread_spawned → timeout + sets the re-engage clock, guarded on status=multithread_spawned', async () => {
    h.state.queue = [{ data: [{ contact_id: 'old1' }], error: null }];
    expect(await degradeRecycleToTimeout('old1', '2026-08-25T00:00:00Z', 2)).toBe(1);
    expect(updateRow()).toMatchObject({ status: 'timeout', disposition: 'timeout', re_engage_at: '2026-08-25T00:00:00Z', re_engage_months: 2 });
    expect(hasCall(h.state.chains[0]!, 'eq', 'status', 'multithread_spawned')).toBe(true); // CAS barrier
  });
  it('a CAS miss (already resolved) → 0', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await degradeRecycleToTimeout('old1', '2026-08-25T00:00:00Z', 2)).toBe(0);
  });
});

// The IDEMPOTENCY KEYSTONE. advanceCampaignTouch is a compare-and-swap so a re-run can't double-advance.
describe('advanceCampaignTouch — compare-and-swap advance', () => {
  const updateRow = () => h.state.chains[0]!.calls.find((c) => c[0] === 'update')![1] as Record<string, unknown>;

  it('advances N→N+1 guarded on (touch_number=from AND status=active); writes the new hooks_used + clock', async () => {
    h.state.queue = [{ data: [{ contact_id: 'c1' }], error: null }];
    const n = await advanceCampaignTouch({ contactId: 'c1', fromTouchNumber: 1, hooksUsed: ['a', 'b'], nextTouchDueAt: '2026-07-01T09:00:00Z', maxTouches: 3 });
    expect(n).toBe(1);
    expect(updateRow()).toMatchObject({ touch_number: 2, status: 'active', hooks_used: ['a', 'b'], next_touch_due_at: '2026-07-01T09:00:00Z' });
    expect(hasCall(h.state.chains[0]!, 'eq', 'touch_number', 1)).toBe(true); // CAS guard
    expect(hasCall(h.state.chains[0]!, 'eq', 'status', 'active')).toBe(true);
  });

  it('the FINAL touch (touch_number == max_touches) stays ACTIVE — not retired to exhausted', async () => {
    // The final staged touch is NOT flipped to 'exhausted' here. It stays 'active' with the
    // clock the caller passed (B/C clears it to null → the operator's send re-anchors it; Phase A emits now+cadence),
    // so the staged-but-unsent final touch is awaiting-send-trackable and the send re-anchors it. getDueCampaigns
    // excludes touch >= max, so it's never re-generated; the disposition sweep handles it post-send+cadence.
    h.state.queue = [{ data: [{ contact_id: 'c1' }], error: null }];
    await advanceCampaignTouch({ contactId: 'c1', fromTouchNumber: 2, hooksUsed: ['a', 'b', 'c'], nextTouchDueAt: '2026-07-01T09:00:00Z', maxTouches: 3 });
    expect(updateRow()).toMatchObject({ touch_number: 3, status: 'active', next_touch_due_at: '2026-07-01T09:00:00Z' });
  });

  it('a B/C final touch passes a null clock through (re-anchors on the operator send), still active', async () => {
    h.state.queue = [{ data: [{ contact_id: 'c1' }], error: null }];
    await advanceCampaignTouch({ contactId: 'c1', fromTouchNumber: 2, hooksUsed: ['a', 'b', 'c'], nextTouchDueAt: null, maxTouches: 3 });
    expect(updateRow()).toMatchObject({ touch_number: 3, status: 'active', next_touch_due_at: null });
  });

  it('a CAS miss (already advanced this window) → 0 rows: no double-advance', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await advanceCampaignTouch({ contactId: 'c1', fromTouchNumber: 1, hooksUsed: [], nextTouchDueAt: null, maxTouches: 3 })).toBe(0);
  });
});

describe('getCampaignState — per-lead sequence-shape read', () => {
  it('getCampaignState returns the current sequence shape, null when none', async () => {
    h.state.queue = [{ data: { status: 'active', touch_number: 2, max_touches: 3, hooks_used: ['a'], next_touch_due_at: '2026-07-01T09:00:00Z' }, error: null }];
    expect(await getCampaignState('c1')).toMatchObject({ status: 'active', touchNumber: 2, maxTouches: 3, hooksUsed: ['a'] });
    h.state.queue = [{ data: null, error: null }];
    expect(await getCampaignState('c1')).toBeNull();
  });
});

// The follow-up path hydrates the thread so the Drafter never repeats + QA can catch
// conversation fabrication. getPriorTouches reads the drafts table, bounds to STRICTLY-prior touches
// (lt touch_number beforeTouch — crash-rescan safety), filters HELD drafts SERVER-SIDE (so the cap is honest),
// dedupes A/B variant rows to one per touch PREFERRING the sent variant, and returns chronological (Touch-1 first).
describe('getPriorTouches — the campaign thread for follow-up differentiation', () => {
  it('bounds to prior touches (lt beforeTouch), filters held server-side, dedupes A/B, returns chronological', async () => {
    h.state.queue = [{
      data: [
        // Touch-1 A/B pair (two rows, same touch_number, same send rank) — deduped to ONE; hook-carrying tiebreak.
        { touch_number: 1, channel: 'email', variant_id: 'a', hook_id: null, subject: 'Idea A', body: 't1 variant a', review_status: 'approved', send_status: 'approved_to_send' },
        { touch_number: 1, channel: 'email', variant_id: 'b', hook_id: 'new-leader', subject: 'Idea B', body: 't1 variant b', review_status: 'approved', send_status: 'approved_to_send' },
        { touch_number: 2, channel: 'email', variant_id: 'followup-t2', hook_id: 'migration-moment', subject: 'Re: idea', body: 't2 body', review_status: 'approved', send_status: 'sent' },
      ],
      error: null,
    }];
    const out = await getPriorTouches('c1', 3); // drafting Touch-3 → priors are touches 1..2
    expect(h.state.chains[0]!.table).toBe('drafts');
    expect(hasCall(h.state.chains[0]!, 'lt', 'touch_number', 3)).toBe(true); // strictly-prior bound SERVER-SIDE
    expect(hasCall(h.state.chains[0]!, 'neq', 'review_status', 'held')).toBe(true); // held filtered SERVER-SIDE
    expect(out.map((t) => t.touchNumber)).toEqual([1, 2]); // one entry per touch, chronological
    expect(out[0]).toMatchObject({ touchNumber: 1, hookId: 'new-leader', body: 't1 variant b' }); // hook tiebreak within equal rank
  });

  it('prefers the SENT variant within a touch (sent > approved_to_send > other) — hookId is only a same-rank tiebreak', async () => {
    // Both variants carry a hook; the SENT one arrives SECOND in query order. The prospect received the sent
    // variant, so QA's repetition/conversation checks must anchor on ITS body — not the unsent sibling's.
    h.state.queue = [{
      data: [
        { touch_number: 1, channel: 'email', variant_id: 'a', hook_id: 'new-leader', subject: 'A', body: 'unsent variant', review_status: 'approved', send_status: 'not_sent' },
        { touch_number: 1, channel: 'email', variant_id: 'b', hook_id: 'board-reporting', subject: 'B', body: 'sent variant', review_status: 'approved', send_status: 'sent' },
      ],
      error: null,
    }];
    const out = await getPriorTouches('c1', 2);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ touchNumber: 1, body: 'sent variant', hookId: 'board-reporting' }); // sent wins despite order
  });

  it('canonicalizes a historical/fragmented hook_id on the way out (so exclusion + QA speak the catalog vocabulary)', async () => {
    // A pre-canonicalization Touch-1 stored a form-drifted id ('HOOK-New-Leader') and a Touch-2 stored a
    // semantic one-off ('board-reporting-retail'). getPriorTouches must fold BOTH to their canonical catalog id;
    // a genuinely-null hook stays null (never coerced to the 'novel-angle' fallback).
    h.state.queue = [{
      data: [
        { touch_number: 1, channel: 'email', variant_id: 'a', hook_id: 'HOOK-New-Leader', subject: 'A', body: 't1', review_status: 'approved', send_status: 'sent' },
        { touch_number: 2, channel: 'email', variant_id: 'followup-t2', hook_id: 'board-reporting-retail', subject: 'Re: A', body: 't2', review_status: 'approved', send_status: 'sent' },
      ],
      error: null,
    }];
    const out = await getPriorTouches('c1', 3);
    expect(out.map((t) => t.hookId)).toEqual(['new-leader', 'board-reporting']); // form + semantic drift both folded
  });

  it('leaves a NULL prior-touch hook as null (never folds a missing hook to novel-angle)', async () => {
    h.state.queue = [{ data: [{ touch_number: 1, channel: 'email', variant_id: 'a', hook_id: null, subject: 'A', body: 't1', review_status: 'approved', send_status: 'sent' }], error: null }];
    const out = await getPriorTouches('c1', 2);
    expect(out[0]!.hookId).toBeNull();
  });

  it('treats a stored id that FORM-normalizes to empty (prefix-only / whitespace) as null, same as recentHookIds', async () => {
    // A truthy-but-contentless stored id ('hook-' or whitespace) means "no hook recorded" — it must come out
    // null, NOT canonicalized onto the 'novel-angle' fallback (which would false-flag QA's repetition
    // check against a hook the touch never actually used).
    h.state.queue = [{
      data: [
        { touch_number: 1, channel: 'email', variant_id: 'a', hook_id: 'hook-', subject: 'A', body: 't1', review_status: 'approved', send_status: 'sent' },
        { touch_number: 2, channel: 'email', variant_id: 'followup-t2', hook_id: '   ', subject: 'Re: A', body: 't2', review_status: 'approved', send_status: 'sent' },
      ],
      error: null,
    }];
    const out = await getPriorTouches('c1', 3);
    expect(out.map((t) => t.hookId)).toEqual([null, null]);
  });

  it('INCLUDES social / Phase-A touches (send_status not_sent, no Gmail draft) — NOT a social no-op', async () => {
    // A LinkedIn follow-up persists not_sent + no gmail_draft_id, but it IS a real touch (review_status approved).
    h.state.queue = [{ data: [{ touch_number: 1, channel: 'linkedin', variant_id: 'followup-t1', hook_id: 'new-leader', subject: null, body: 'linkedin touch 1', review_status: 'approved', send_status: 'not_sent' }], error: null }];
    const out = await getPriorTouches('c1', 2);
    expect(out.map((t) => t.body)).toEqual(['linkedin touch 1']); // included despite no sent/gmail_draft_id
  });

  it('caps by DISTINCT touch (not variant rows) so the earliest touch is never truncated out', async () => {
    // 4 touches, each an A/B pair = 8 rows. A row-level DB limit would cut the earliest touch; the touch-level
    // cap (default 3) keeps the 3 most-recent DISTINCT touches: 2,3,4 (chronological).
    const rows: any[] = [];
    for (const tn of [4, 3, 2, 1]) for (const v of ['a', 'b']) rows.push({ touch_number: tn, channel: 'email', variant_id: v, hook_id: 'h' + tn, subject: 's', body: `t${tn}${v}`, review_status: 'approved', send_status: 'sent' });
    h.state.queue = [{ data: rows, error: null }];
    const out = await getPriorTouches('c1', 5); // drafting Touch-5, default limit 3 distinct touches
    expect(out.map((t) => t.touchNumber)).toEqual([2, 3, 4]);
  });

  it('returns [] when the contact has no drafts', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await getPriorTouches('c1', 2)).toEqual([]);
  });

  it('throws a getPriorTouches-prefixed error on a DB failure (the follow-up scheduler HOLDS on it)', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(getPriorTouches('c1', 2)).rejects.toThrow(/getPriorTouches/);
  });
});

// Stop: terminal + idempotent, clears the clock so the due-query can never re-pick it.
describe('stopCampaign — terminate a sequence on reply/manual stop', () => {
  const updateRow = () => h.state.chains[0]!.calls.find((c) => c[0] === 'update')![1] as Record<string, unknown>;

  it('stops a live (active OR needs_disposition) sequence: sets status + clears the clock, guarded so a terminal one is never reopened', async () => {
    h.state.queue = [{ data: [{ contact_id: 'c1' }], error: null }];
    const n = await stopCampaign('c1', 'stopped_reply');
    expect(n).toBe(1);
    expect(updateRow()).toMatchObject({ status: 'stopped_reply', next_touch_due_at: null });
    expect(hasCall(h.state.chains[0]!, 'eq', 'contact_id', 'c1')).toBe(true);
    // a reply wins over a surfaced (needs_disposition) sequence — but never a terminal/parked one
    expect(hasCall(h.state.chains[0]!, 'in', 'status', ['active', 'needs_disposition'])).toBe(true);
    expect(updateRow()).not.toHaveProperty('re_engage_at'); // reply does NOT touch the re-engage clock
  });

  it('no live sequence (already terminal / no campaign) → 0 rows, idempotent no-op', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await stopCampaign('c1', 'stopped_reply')).toBe(0);
  });

  it('a late reply also stops a surfaced (needs_disposition) sequence — reply wins over the fork', async () => {
    h.state.queue = [{ data: [{ contact_id: 'c1' }], error: null }];
    expect(await stopCampaign('c1', 'stopped_reply')).toBe(1);
    expect(hasCall(h.state.chains[0]!, 'in', 'status', ['active', 'needs_disposition'])).toBe(true);
  });

  // A MANUAL HOLD is the operator's explicit stop and must reach a `timeout`-parked card too (and
  // null its re-engage clock), so a held parked card can't silently re-engage later against the instruction.
  it('a manual hold ALSO terminates a timeout-parked campaign AND clears re_engage_at', async () => {
    h.state.queue = [{ data: [{ contact_id: 'c1' }], error: null }];
    const n = await stopCampaign('c1', 'stopped_manual', 'operator hold');
    expect(n).toBe(1);
    expect(updateRow()).toMatchObject({ status: 'stopped_manual', next_touch_due_at: null, re_engage_at: null });
    // the manual-hold status set INCLUDES 'timeout' (the parked state), so a hold reaches a parked card
    expect(hasCall(h.state.chains[0]!, 'in', 'status', ['active', 'needs_disposition', 'timeout'])).toBe(true);
  });

  it('reply/bounce keep the NARROWER set (never reopen a parked timeout) and never null re_engage_at', async () => {
    for (const status of ['stopped_reply', 'stopped_bounce'] as const) {
      h.state.queue = [{ data: [{ contact_id: 'c1' }], error: null }];
      h.state.chains = [];
      await stopCampaign('c1', status);
      expect(hasCall(h.state.chains[0]!, 'in', 'status', ['active', 'needs_disposition'])).toBe(true);
      expect(updateRow()).not.toHaveProperty('re_engage_at');
    }
  });

  it('throws with a stopCampaign prefix on a DB error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(stopCampaign('c1', 'stopped_manual', 'operator hold')).rejects.toThrow(/stopCampaign/);
  });
});

describe('countApprovedSocialDrafts — approved_to_send NON-email drafts (gates the social Staged move)', () => {
  it('filters to non-email + approved_to_send for the contact, returns the row count', async () => {
    h.state.queue = [{ data: [{ id: 'd1' }, { id: 'd2' }], error: null }];
    const n = await countApprovedSocialDrafts('c1');
    expect(n).toBe(2);
    const chain = h.state.chains[0]!;
    expect(chain.table).toBe('drafts');
    expect(hasCall(chain, 'eq', 'contact_id', 'c1')).toBe(true);
    expect(hasCall(chain, 'neq', 'channel', 'email')).toBe(true); // social only
    expect(hasCall(chain, 'eq', 'send_status', 'approved_to_send')).toBe(true);
  });

  it('no social drafts → 0 (a 0-draft approval never social-transitions)', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await countApprovedSocialDrafts('c1')).toBe(0);
  });

  it('throws with a countApprovedSocialDrafts prefix on error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(countApprovedSocialDrafts('c1')).rejects.toThrow(/countApprovedSocialDrafts/);
  });
});

describe('getBoardSnapshot — per-ticket board export for board_audit', () => {
  it('maps contacts + embedded account + draft dispositions; normalizes account-as-array; honors the limit', async () => {
    h.state.queue = [{
      data: [
        { full_name: 'Jordan M***s', title: 'VP', status: 'ready_for_review', tier: 'A', assigned_channel: 'email', assigned_hook_id: 'h1', work_email: 'jordan@northwind.example', linear_issue_id: 'GTM-1', accounts: { company_name: 'Northwind Labs', trigger_signal: 'new VP of Marketing' }, drafts: [{ review_status: 'approved' }, { review_status: 'held' }] },
        { full_name: 'Riley K***e', title: null, status: 'qualified', tier: 'B', assigned_channel: 'linkedin', assigned_hook_id: null, work_email: null, linear_issue_id: null, accounts: [{ company_name: 'Harbor Ledger', trigger_signal: null }], drafts: [] },
      ],
      error: null,
    }];
    const rows = await getBoardSnapshot(250);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ linearIssueId: 'GTM-1', company: 'Northwind Labs', contact: 'Jordan M***s', status: 'ready_for_review', tier: 'A', channel: 'email', hookId: 'h1', emailRevealed: true, trigger: 'new VP of Marketing', drafts: { total: 2, approved: 1, held: 1, pending: 0 } });
    expect(rows[1]).toMatchObject({ company: 'Harbor Ledger', emailRevealed: false, drafts: { total: 0, approved: 0, held: 0, pending: 0 } }); // PostgREST one-relation as array → normalized
    expect(hasCall(h.state.chains[0]!, 'limit', 250)).toBe(true);
    // Ticket-less contacts (GTM_ACCOUNT_TICKETS bench secondaries) are excluded server-side — this is a
    // PER-TICKET board, and a bench row has no linear_issue_id at all.
    expect(hasCall(h.state.chains[0]!, 'not', 'linear_issue_id', 'is', null)).toBe(true);
  });

  it('throws with a getBoardSnapshot prefix on error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(getBoardSnapshot(10)).rejects.toThrow(/getBoardSnapshot/);
  });
});

describe('getContactDossier — fresh fields for the approval dossier', () => {
  it('maps the contact + embedded account to the dossier shape', async () => {
    h.state.queue = [{ data: { full_name: 'Jordan M.', work_email: 'jordan@northwind.example', title: 'VP Marketing', assigned_channel: 'email', assigned_hook_id: 'h1', linkedin_url: null, accounts: { company_name: 'Northwind Labs' } }, error: null }];
    const d = await getContactDossier('c1');
    expect(d).toMatchObject({ fullName: 'Jordan M.', workEmail: 'jordan@northwind.example', title: 'VP Marketing', company: 'Northwind Labs', channel: 'email', hookId: 'h1', linkedinUrl: null });
    expect(hasCall(h.state.chains[0]!, 'eq', 'id', 'c1')).toBe(true);
  });
  it('PostgREST one-relation as a 1-element array is normalized (company still resolves)', async () => {
    h.state.queue = [{ data: { full_name: 'Jordan', work_email: null, title: null, assigned_channel: 'linkedin', assigned_hook_id: null, linkedin_url: null, accounts: [{ company_name: 'Harbor Ledger' }] }, error: null }];
    const d = await getContactDossier('c1');
    expect(d?.company).toBe('Harbor Ledger');
  });
  it('no contact row → null', async () => {
    h.state.queue = [{ data: null, error: null }];
    expect(await getContactDossier('c1')).toBeNull();
  });
});

describe('setContactRevealedIdentity — un-mask on reveal', () => {
  it('persists work_email AND full_name when a name is given (the un-mask)', async () => {
    h.state.queue = [{ data: null, error: null }];
    await setContactRevealedIdentity('c1', { workEmail: 'jordan@northwind.example', fullName: 'Jordan M.' });
    const upd = h.state.chains[0]!.calls.find((c) => c[0] === 'update');
    expect(upd![1]).toMatchObject({ work_email: 'jordan@northwind.example', full_name: 'Jordan M.' });
    expect(hasCall(h.state.chains[0]!, 'eq', 'id', 'c1')).toBe(true);
  });
  it('persists ONLY work_email when no name (never blanks the existing name)', async () => {
    h.state.queue = [{ data: null, error: null }];
    await setContactRevealedIdentity('c1', { workEmail: 'jordan@northwind.example' });
    const upd = h.state.chains[0]!.calls.find((c) => c[0] === 'update');
    expect(upd![1]).toMatchObject({ work_email: 'jordan@northwind.example' });
    expect((upd![1] as Record<string, unknown>).full_name).toBeUndefined();
  });
});

describe('campaign_state→contacts embeds disambiguate the FK (PGRST201 guard — 0014 adds spawned_contact_id)', () => {
  // 0014 adds a SECOND FK campaign_state.spawned_contact_id → contacts(id), so a bare `contacts!inner`
  // embed is ambiguous (PGRST201) and fails every campaign_state read (the nightly sweeps + the
  // followups due-query). Every embed must name campaign_state_contact_id_fkey explicitly.
  const lastSelectArg = (table: string): string => {
    const chain = [...h.state.chains].reverse().find((c) => c.table === table);
    const sel = chain?.calls.find((c) => c[0] === 'select');
    return String(sel?.[1] ?? '');
  };

  const cases: Array<[string, () => Promise<unknown>]> = [
    ['getDueCampaigns', () => getDueCampaigns('2026-06-29T00:00:00Z', 5)],
    ['getAwaitingSendStalls', () => getAwaitingSendStalls('2026-06-29T00:00:00Z')],
    ['getCampaignsAwaitingDisposition', () => getCampaignsAwaitingDisposition('2026-06-29T00:00:00Z')],
    ['getCampaignsNeedingGrace', () => getCampaignsNeedingGrace('2026-06-29T00:00:00Z')],
    ['getRecyclePendingCampaigns', () => getRecyclePendingCampaigns(false)],
    ['getAccountCampaignContacts', () => getAccountCampaignContacts('acc1')],
  ];

  it.each(cases)('%s names contacts!campaign_state_contact_id_fkey (not a bare contacts embed)', async (_name, fn) => {
    h.state.queue = [{ data: [], error: null }];
    await fn();
    const arg = lastSelectArg('campaign_state');
    expect(arg).toContain('contacts!campaign_state_contact_id_fkey');
    expect(arg).not.toMatch(/contacts!inner/); // the ambiguous form must not be used
  });
});

describe('insertRunMetrics — one run_metrics row with token tally + derived duration', () => {
  it('inserts token totals, run facts, and a duration computed from start/finish', async () => {
    h.state.queue = [{ data: null, error: null }];
    await insertRunMetrics({
      runId: 'r1',
      runDate: '2026-06-29',
      triggerSource: 'cron',
      phase: 'C',
      startedAtIso: '2026-06-29T16:45:00.000Z',
      finishedAtIso: '2026-06-29T17:41:00.000Z',
      tokens: { inputTokens: 1, outputTokens: 2, cacheCreationTokens: 3, cacheReadTokens: 4, totalTokens: 6, calls: 5 },
      tokensByPhase: { source: { totalTokens: 6 } },
      tokensByAgent: { sdr: { totalTokens: 6 } },
      qualifiedCount: 34,
      qualifiedByTier: { A: 5, B: 29, C: 0, D: 0 },
      apolloCredits: 0,
      gapsCount: 13,
    });
    const chain = h.state.chains.find((c) => c.table === 'run_metrics');
    expect(chain).toBeTruthy();
    const ins = chain!.calls.find((c) => c[0] === 'insert');
    expect(ins![1]).toMatchObject({
      run_id: 'r1',
      run_date: '2026-06-29',
      tokens_total: 6,
      agent_calls: 5,
      duration_s: 3360,
      qualified_total: 34,
      gaps_count: 13,
    });
  });

  it('throws with an insertRunMetrics prefix on error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(
      insertRunMetrics({
        runId: 'r2', runDate: '2026-06-29', triggerSource: 'cron', phase: 'C',
        startedAtIso: '2026-06-29T00:00:00.000Z', finishedAtIso: '2026-06-29T00:01:00.000Z',
        tokens: { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0, totalTokens: 0, calls: 0 },
        tokensByPhase: {}, tokensByAgent: {}, qualifiedCount: 0, qualifiedByTier: {}, apolloCredits: 0, gapsCount: 0,
      }),
    ).rejects.toThrow(/insertRunMetrics/);
  });
});

describe('getRunMetrics — recent rows newest-first for the dashboard', () => {
  it('selects run_metrics ordered by started_at desc with a limit, and maps snake_case → camelCase', async () => {
    h.state.queue = [{
      data: [{
        run_id: 'r1', run_date: '2026-06-29', trigger_source: 'cron', phase: 'C',
        started_at: '2026-06-29T16:45:00.000Z', finished_at: '2026-06-29T17:41:00.000Z', duration_s: 3360,
        tokens_input: 10, tokens_output: 4, tokens_cache_creation: 2, tokens_cache_read: 99, tokens_total: 16, agent_calls: 7,
        tokens_by_phase: { source: { totalTokens: 16 } }, tokens_by_agent: { sdr: { totalTokens: 16 } },
        qualified_total: 34, qualified_by_tier: { A: 5, B: 29 }, apollo_credits: 0, gaps_count: 13,
      }],
      error: null,
    }];
    const rows = await getRunMetrics(30);
    const chain = h.state.chains.find((c) => c.table === 'run_metrics');
    expect(chain).toBeTruthy();
    expect(hasCall(chain!, 'order', 'started_at', { ascending: false })).toBe(true);
    expect(hasCall(chain!, 'limit', 30)).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ runId: 'r1', tokensTotal: 16, agentCalls: 7, qualifiedTotal: 34, durationS: 3360 });
    expect(rows[0]!.qualifiedByTier).toEqual({ A: 5, B: 29 });
  });

  it('throws with a getRunMetrics prefix on error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(getRunMetrics()).rejects.toThrow(/getRunMetrics/);
  });
});

describe('findContactIdByEmail — exact case-folded match (no ilike wildcard injection)', () => {
  it('queries with .eq on a lowercased address (NEVER .ilike) and returns the id', async () => {
    h.state.queue = [{ data: { id: 'c1' }, error: null }];
    expect(await findContactIdByEmail('Jane@KestrelPay.example')).toBe('c1');
    const [chain] = h.state.chains;
    expect(hasCall(chain!, 'eq', 'work_email', 'jane@kestrelpay.example')).toBe(true); // lowercased exact match
    expect(chain!.calls.some((c) => c[0] === 'ilike')).toBe(false); // no ilike, so no wildcard operator to inject
  });

  it('a forged wildcard address is matched LITERALLY via .eq, so % cannot match a real contact', async () => {
    h.state.queue = [{ data: null, error: null }];
    expect(await findContactIdByEmail('j%@kestrelpay.example')).toBeNull();
    const [chain] = h.state.chains;
    expect(hasCall(chain!, 'eq', 'work_email', 'j%@kestrelpay.example')).toBe(true); // % passed as a literal, not a wildcard
    expect(chain!.calls.some((c) => c[0] === 'ilike')).toBe(false);
  });

  it('a non-address (empty / no-@ / no-dot-domain / double-@) returns null WITHOUT touching the DB', async () => {
    for (const bad of ['', '   ', 'not-an-email', 'a@b', '<broken>', 'two@@kestrelpay.example']) {
      h.state.queue = [];
      h.state.chains = [];
      expect(await findContactIdByEmail(bad)).toBeNull();
      expect(h.state.chains).toHaveLength(0); // never issued a query
    }
  });

  it('still matches legitimate addresses that contain underscores/plus/subdomains', async () => {
    for (const ok of ['jane_doe@kestrelpay.example', 'jane+tag@kestrelpay.example', 'a@mail.sub.kestrelpay.example']) {
      h.state.queue = [{ data: { id: 'cX' }, error: null }];
      h.state.chains = [];
      expect(await findContactIdByEmail(ok)).toBe('cX');
      expect(h.state.chains).toHaveLength(1); // a valid address DOES query
    }
  });
});

// markContactEmailBounced (0021) — first-bounce-wins mark whose return value doubles as the
// "newly marked" signal the intake card-flag gates on.
describe('markContactEmailBounced — one-time mark, idempotent on the 7-day rescan', () => {
  it('marks an unmarked contact (update gated on email_bounced_at IS NULL) and returns 1', async () => {
    h.state.queue = [{ data: [{ id: 'c1' }], error: null }];
    const n = await markContactEmailBounced('c1');
    expect(n).toBe(1);
    const chain = h.state.chains[0]!;
    expect(chain.table).toBe('contacts');
    expect(hasCall(chain, 'eq', 'id', 'c1')).toBe(true);
    expect(hasCall(chain, 'is', 'email_bounced_at', null)).toBe(true); // first bounce wins — never overwrites
  });

  it('an already-marked contact matches 0 rows → returns 0 (the rescan re-flag gate)', async () => {
    h.state.queue = [{ data: [], error: null }];
    expect(await markContactEmailBounced('c1')).toBe(0);
  });

  it('throws on a DB error (intake catches it into a gap)', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(markContactEmailBounced('c1')).rejects.toThrow(/markContactEmailBounced/);
  });
});

// gtm_append_learnings (0020) — the atomic, race-safe learnings append. The retry wrapper re-reads the
// freshest parent, re-runs the caller's merge, and CAS-submits; -1 from the RPC = lost the race → retry.
describe('appendLearningsWithRetry — atomic learnings append with optimistic concurrency', () => {
  it('happy path: reads the latest parent, builds on it, submits with expected_parent_version', async () => {
    h.state.queue = [{ data: { version: 41, content: { a: 1 }, summary: 's41' }, error: null }];
    h.state.rpcQueue = [{ data: 42, error: null }];

    const res = await appendLearningsWithRetry((parent) => ({
      content: { ...(parent?.content ?? {}), b: 2 },
      summary: 'run x',
      writtenBy: 'PM',
      sourceRunId: 'run_1',
    }));

    expect(res).toEqual({ version: 42, wrote: true });
    expect(h.state.rpcCalls).toHaveLength(1);
    expect(h.state.rpcCalls[0]!.fn).toBe('gtm_append_learnings');
    expect(h.state.rpcCalls[0]!.args).toMatchObject({
      expected_parent_version: 41,
      new_content: { a: 1, b: 2 },
      new_summary: 'run x',
      new_written_by: 'PM',
      new_source_run_id: 'run_1',
    });
  });

  it('lost race (-1) → re-reads the FRESH parent, re-merges, and wins on the retry', async () => {
    h.state.queue = [
      { data: { version: 41, content: { theirs: false }, summary: null }, error: null }, // attempt 1 parent
      { data: { version: 42, content: { theirs: true }, summary: null }, error: null }, // attempt 2 parent (the winner's row)
    ];
    h.state.rpcQueue = [
      { data: -1, error: null }, // attempt 1: another writer landed first
      { data: 43, error: null }, // attempt 2: wins
    ];
    const seenParents: unknown[] = [];

    const res = await appendLearningsWithRetry((parent) => {
      seenParents.push(parent?.version);
      return { content: { ...(parent?.content ?? {}), mine: true } };
    });

    expect(res).toEqual({ version: 43, wrote: true });
    expect(seenParents).toEqual([41, 42]); // the merge re-ran on the fresh parent
    // the winning submit carried BOTH writers' deltas — the lost-update clobber is gone
    expect((h.state.rpcCalls[1]!.args as any).new_content).toEqual({ theirs: true, mine: true });
    expect((h.state.rpcCalls[1]!.args as any).expected_parent_version).toBe(42);
  });

  it('gives up after maxAttempts consecutive lost races (safe to retry next cron)', async () => {
    h.state.queue = [
      { data: { version: 1, content: {}, summary: null }, error: null },
      { data: { version: 2, content: {}, summary: null }, error: null },
      { data: { version: 3, content: {}, summary: null }, error: null },
    ];
    h.state.rpcQueue = [
      { data: -1, error: null },
      { data: -1, error: null },
      { data: -1, error: null },
    ];
    await expect(appendLearningsWithRetry(() => ({ content: {} }))).rejects.toThrow(/lost the version race 3×/);
  });

  it('build returning null (dedup hit) skips the write entirely — no RPC call', async () => {
    h.state.queue = [{ data: { version: 7, content: { operatorCoachingSeen: ['GTM-1|hallucination'] }, summary: null }, error: null }];

    const res = await appendLearningsWithRetry(() => null);

    expect(res).toEqual({ version: 7, wrote: false });
    expect(h.state.rpcCalls).toHaveLength(0);
  });

  it('empty table: parent null → expected_parent_version 0 (the RPC accepts a first version)', async () => {
    h.state.queue = [{ data: null, error: null }];
    h.state.rpcQueue = [{ data: 1, error: null }];

    const res = await appendLearningsWithRetry(() => ({ content: { first: true } }));

    expect(res).toEqual({ version: 1, wrote: true });
    expect((h.state.rpcCalls[0]!.args as any).expected_parent_version).toBe(0);
  });

  it('rpc error → throws (caller degrades to a gap; nothing half-written server-side)', async () => {
    h.state.queue = [{ data: { version: 1, content: {}, summary: null }, error: null }];
    h.state.rpcQueue = [{ data: null, error: { message: 'function gtm_append_learnings does not exist' } }];
    await expect(appendLearningsWithRetry(() => ({ content: {} }))).rejects.toThrow(/appendLearningsWithRetry/);
  });

  it('getLatestLearnings reads the newest row by version WITHOUT an is_active filter (heals a stranded no-active table)', async () => {
    h.state.queue = [{ data: { version: 9, content: { operatorCoaching: ['rule'] }, summary: 'v9' }, error: null }];

    const row = await getLatestLearnings();

    expect(row).toEqual({ version: 9, content: { operatorCoaching: ['rule'] }, summary: 'v9' });
    const chain = h.state.chains[0]!;
    expect(chain.table).toBe('learnings');
    expect(hasCall(chain, 'order', 'version', { ascending: false })).toBe(true);
    expect(hasCall(chain, 'limit', 1)).toBe(true);
    expect(chain.calls.some((c) => c[0] === 'eq' && c[1] === 'is_active')).toBe(false); // active OR not
  });
});

describe('findInFlightContactApolloIds — the exact, expiry-free duplicate-Touch-1 signal', () => {
  it('unions pipeline-status contacts (contacts.status) with live/parked campaigns (campaign_state)', async () => {
    h.state.queue = [
      // 1st from(): contacts by apollo id. apc_1 is awaiting approval; apc_2 is a plain contact; apc_3 has no row.
      { data: [
        { id: 'u1', apollo_contact_id: 'apc_1', status: 'ready_for_review' },
        { id: 'u2', apollo_contact_id: 'apc_2', status: 'sourced' },
      ], error: null },
      // 2nd from(): campaign_state for [u1,u2] filtered to in-flight statuses → u2 is active.
      { data: [{ contact_id: 'u2', status: 'active' }], error: null },
    ];
    const res = await findInFlightContactApolloIds(['apc_1', 'apc_2', 'apc_3']);
    expect(res.sort()).toEqual(['apc_1', 'apc_2']); // apc_1 by status, apc_2 by campaign; apc_3 (no contact) excluded
    // the contacts read is keyed on apollo_contact_id, the campaign read on the resolved contact uuids
    expect(hasCall(h.state.chains[0]!, 'in', 'apollo_contact_id', ['apc_1', 'apc_2', 'apc_3'])).toBe(true);
    expect(hasCall(h.state.chains[1]!, 'in', 'contact_id', ['u1', 'u2'])).toBe(true);
  });

  it('skips the campaign_state query entirely when no candidate has a contact row', async () => {
    h.state.queue = [{ data: [], error: null }]; // no contacts matched
    const res = await findInFlightContactApolloIds(['apc_x']);
    expect(res).toEqual([]);
    expect(h.state.chains).toHaveLength(1); // only the contacts read ran
  });

  it('empty input short-circuits with no query', async () => {
    const res = await findInFlightContactApolloIds([]);
    expect(res).toEqual([]);
    expect(h.state.chains).toHaveLength(0);
  });

  it('throws on a contacts read error (crmFilter catches it and degrades to ledger+DNC)', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(findInFlightContactApolloIds(['apc_1'])).rejects.toThrow(/findInFlightContactApolloIds\(contacts\)/);
  });
});

// ── One ticket per company (GTM_ACCOUNT_TICKETS) — findActiveAccountTicket's campaign-aware liveness
// check: contacts.status alone can't see a campaign that finished (no writer ever moves it off 'approved'),
// so a status-matched candidate whose campaign_state row shows it's actually CLOSED must be skipped in favor
// of the next candidate (or null). ──
describe('findActiveAccountTicket — status match + campaign-aware liveness cross-check', () => {
  it('no status-matched candidate → null, and the campaign_state query never runs', async () => {
    h.state.queue = [{ data: [], error: null }];
    const res = await findActiveAccountTicket('acct_1');
    expect(res).toBeNull();
    expect(h.state.chains).toHaveLength(1); // no wasted campaign_state round-trip
  });

  it('a single candidate with NO campaign_state row (still pre-send / in the approval queue) is trusted on status alone', async () => {
    h.state.queue = [
      { data: [{ id: 'c1', apollo_contact_id: 'apc_1', linear_issue_id: 'GTM-1' }], error: null },
      { data: [], error: null }, // no campaign_state row for c1
    ];
    const res = await findActiveAccountTicket('acct_1');
    expect(res).toEqual({ contactId: 'c1', apolloContactId: 'apc_1', linearIssueId: 'GTM-1' });
    expect(hasCall(h.state.chains[0]!, 'eq', 'do_not_contact', false)).toBe(true);
    expect(hasCall(h.state.chains[0]!, 'in', 'status', ['qualified', 'ready_for_review', 'approved'])).toBe(true);
  });

  it('the most-recently-updated candidate has a CLOSED campaign (status-stale) → skipped in favor of the next candidate', async () => {
    h.state.queue = [
      {
        data: [
          { id: 'stale', apollo_contact_id: 'apc_stale', linear_issue_id: 'GTM-1' }, // newest — but its campaign finished
          { id: 'live', apollo_contact_id: 'apc_live', linear_issue_id: 'GTM-2' },
        ],
        error: null,
      },
      { data: [{ contact_id: 'stale', status: 'closed_no_response' }], error: null }, // no row for 'live' → trusted on status
    ];
    const res = await findActiveAccountTicket('acct_1');
    expect(res).toEqual({ contactId: 'live', apolloContactId: 'apc_live', linearIssueId: 'GTM-2' });
  });

  it('EVERY candidate has a closed campaign → null (no live ticket for this account)', async () => {
    h.state.queue = [
      { data: [{ id: 'c1', apollo_contact_id: 'apc_1', linear_issue_id: 'GTM-1' }], error: null },
      { data: [{ contact_id: 'c1', status: 'stopped_manual' }], error: null },
    ];
    const res = await findActiveAccountTicket('acct_1');
    expect(res).toBeNull();
  });

  it('an IN-FLIGHT campaign_state row (active/timeout/etc.) keeps the candidate live', async () => {
    h.state.queue = [
      { data: [{ id: 'c1', apollo_contact_id: 'apc_1', linear_issue_id: 'GTM-1' }], error: null },
      { data: [{ contact_id: 'c1', status: 'timeout' }], error: null },
    ];
    const res = await findActiveAccountTicket('acct_1');
    expect(res).toEqual({ contactId: 'c1', apolloContactId: 'apc_1', linearIssueId: 'GTM-1' });
  });

  it('throws with a findActiveAccountTicket prefix on a contacts-read error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(findActiveAccountTicket('acct_1')).rejects.toThrow(/findActiveAccountTicket/);
  });
});

describe('findBenchedAccountContactIds — the already-announced bench roster for an account', () => {
  it('maps to a Set of apollo_contact_id, dropping null/empty', async () => {
    h.state.queue = [
      { data: [{ apollo_contact_id: 'apc_1' }, { apollo_contact_id: null }, { apollo_contact_id: 'apc_2' }], error: null },
    ];
    const res = await findBenchedAccountContactIds('acct_1');
    expect(res).toEqual(new Set(['apc_1', 'apc_2']));
    expect(hasCall(h.state.chains[0]!, 'eq', 'account_id', 'acct_1')).toBe(true);
    expect(hasCall(h.state.chains[0]!, 'eq', 'status', 'bench')).toBe(true);
  });

  it('throws with a findBenchedAccountContactIds prefix on error', async () => {
    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(findBenchedAccountContactIds('acct_1')).rejects.toThrow(/findBenchedAccountContactIds/);
  });
});

// ── getExperimentCellStats: the load-bearing readout math (0022 mirror), tested DIRECTLY on
// seeded rows so the sent-denominator and null-not-0 semantics cannot silently mutate. ──
describe('getExperimentCellStats — cell vs complement, sent denominator, null-not-0', () => {
  const row = (o: { hook?: string; channel?: string; tier?: string | null; sent?: boolean; outcome?: string }) => ({
    hook_id: o.hook ?? 'hook-a',
    channel: o.channel ?? 'email',
    sent_at: o.sent ? '2026-07-10T00:00:00Z' : null,
    outcome: o.outcome ?? 'no_reply',
    contacts: o.tier === null ? null : { tier: o.tier ?? 'A' },
  });

  it('splits window rows into cell vs complement and keys rates on the SENT denominator', async () => {
    h.state.queue = [{
      data: [
        // cell = {hookId: 'hook-a', tier: 'A'} — 3 rows: 2 sent (1 reply), 1 staged-only
        row({ sent: true, outcome: 'reply' }),
        row({ sent: true, outcome: 'no_reply' }),
        row({ sent: false }),
        // complement: wrong hook (sent, positive), wrong tier (sent), missing contact embed (sent)
        row({ hook: 'hook-b', sent: true, outcome: 'positive' }),
        row({ tier: 'B', sent: true, outcome: 'meeting' }),
        row({ tier: null, sent: true, outcome: 'reply' }),
      ],
      error: null,
    }];
    const { cell, complement } = await getExperimentCellStats({ hookId: 'hook-a', tier: 'A' });

    expect(cell).toEqual({ staged: 3, sent: 2, replies: 1, positives: 0, replyRate: 50, positiveRate: 0 });
    // meeting + positive both count as replies AND positives; the tier-less row routes to complement
    expect(complement).toEqual({ staged: 3, sent: 3, replies: 3, positives: 2, replyRate: 100, positiveRate: expect.closeTo(66.7, 1) });
    const [chain] = h.state.chains;
    expect(chain!.table).toBe('ab_log');
    expect(chain!.calls.some((c) => c[0] === 'gte' && c[1] === 'staged_at')).toBe(true); // windowed
  });

  it('a side with ZERO sends keeps NULL rates — "never sent" must never read as "sent, 0%"', async () => {
    h.state.queue = [{
      data: [row({ sent: false }), row({ hook: 'hook-b', sent: false })], // both sides staged-only
      error: null,
    }];
    const { cell, complement } = await getExperimentCellStats({ hookId: 'hook-a' });
    expect(cell).toEqual({ staged: 1, sent: 0, replies: 0, positives: 0, replyRate: null, positiveRate: null });
    expect(complement.replyRate).toBeNull();
  });

  it('an empty cell spec matches everything (complement empty); a read error throws with the fn prefix', async () => {
    h.state.queue = [{ data: [row({ sent: true, outcome: 'reply' }), row({ hook: 'x', channel: 'linkedin', tier: 'B', sent: false })], error: null }];
    const all = await getExperimentCellStats({});
    expect(all.cell.staged).toBe(2);
    expect(all.complement.staged).toBe(0);

    h.state.queue = [{ data: null, error: { message: 'boom' } }];
    await expect(getExperimentCellStats({ hookId: 'h' })).rejects.toThrow(/getExperimentCellStats/);
  });
});
