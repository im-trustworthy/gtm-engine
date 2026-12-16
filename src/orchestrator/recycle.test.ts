// recyclePhase + recycleContact. Pins the spawn (upsert→CAS→emit + old→new link + ledger),
// the account cap park, the two fail-closed paths (GESTURE→degrade-to-Timeout, AUTO-FIRE→park), the no-qualify
// fail-closed, the CAS-loss skip, the account-read-fail HOLD (not resolve), and recycleContact's code-side exclusion.
// The DB layer + qualifySegment + the SDR runAgent are mocked so the branching is exercised in isolation.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mPending, mAccountContacts, mBench, mSetSpawned, mDegrade, mUpsert, mQualify, mRunAgent } = vi.hoisted(() => ({
  mPending: vi.fn(), mAccountContacts: vi.fn(), mBench: vi.fn(), mSetSpawned: vi.fn(), mDegrade: vi.fn(), mUpsert: vi.fn(), mQualify: vi.fn(), mRunAgent: vi.fn(),
}));
vi.mock('../integrations/supabase', () => ({
  getRecyclePendingCampaigns: mPending,
  getAccountCampaignContacts: mAccountContacts,
  getBenchContactsForAccount: mBench,
  setSpawnedContactId: mSetSpawned,
  degradeRecycleToTimeout: mDegrade,
  upsertContact: mUpsert,
}));
vi.mock('../pipeline/qualify', () => ({ qualifySegment: mQualify }));
vi.mock('../agents/run-agent', () => ({ runAgent: mRunAgent }));
vi.mock('../agents/tool-allowlist', () => ({ wiringFor: () => ({ tools: [], allowedToolNames: [], disallowedToolNames: [] }) }));

import { recyclePhase, recycleContact } from './recycle';
import { makeRunContext } from '../testkit/fixtures';
import { BenchFreshnessResultSchema } from '../agents/schemas';

const pc = (o: Record<string, unknown> = {}) => ({
  contactId: 'old1', apolloContactId: 'apc_old', status: 'multithread_spawned', accountId: 'acct1', tier: 'B',
  title: 'Marketing Ops Manager', linearIssueId: 'iss_1', reEngageMonths: 2, lifecycleStage: 'sent',
  account: { companyName: 'Northwind Labs', domain: 'northwind.example', vertical: 'b2b software', accountIdentity: 'northwind.example', triggerSignal: 'old funding round', icpFitRationale: 'fit' },
  ...o,
});
const sourcedPool = (apolloId = 'apc_new') => ({
  accounts: [{ ref: 'a', companyName: 'Northwind Labs', domain: 'northwind.example', vertical: 'b2b software', triggerSignal: 'FRESH partnership', signalSource: 'apollo', icpFitRationale: 'fit' }],
  contacts: [{ apolloContactId: apolloId, accountRef: 'a', companyName: 'Northwind Labs', firstName: 'Pat', maskedLastName: 'L.', title: 'VP Revenue Operations', hasEmail: true, triggerSignal: 'FRESH partnership', signalSource: 'apollo', icpFitRationale: 'fit' }],
  keyInsights: [],
});
const pursueLead = (apolloId = 'apc_new', score = 80) => ({
  contact: { apolloContactId: apolloId, accountRef: 'recycle:old1', companyName: 'Northwind Labs', firstName: 'Pat', maskedLastName: 'L.', title: 'VP Revenue Operations', hasEmail: true, triggerSignal: 'FRESH partnership', signalSource: 'apollo', icpFitRationale: 'fit' },
  score, scoreBreakdown: { icpFit: 1, signalStrength: 1, timing: 1, reachability: 1, strategicValue: 1 },
  tier: 'A', disposition: 'pursue', assignedChannel: 'email', assignedHookId: 'new-hook', enrichmentNeed: 'not_needed', rationale: 'fresh',
});
const fakeCoord = () => ({
  transition: vi.fn().mockResolvedValue(undefined), setPriority: vi.fn().mockResolvedValue(undefined),
  removeLabel: vi.fn().mockResolvedValue(true), addLabel: vi.fn().mockResolvedValue(true), postWork: vi.fn().mockResolvedValue(true),
});
const benchCandidate = (o: Record<string, unknown> = {}) => ({
  contactId: 'bench1', apolloContactId: 'apc_bench', fullName: 'Riley K.', title: 'Director of Demand Generation',
  seniority: 'director', linkedinUrl: 'https://linkedin.example/in/riley', score: 72,
  insights: ['discovered a fresh hire'], sources: [{ label: 'src', url: 'https://example.com/src' }],
  ...o,
});
const withBenchFirst = (overrides: Record<string, unknown> = {}) => makeRunContext({ config: { ...makeRunContext().config, recycleBenchFirst: true }, ...overrides });

beforeEach(() => {
  for (const m of [mPending, mAccountContacts, mBench, mSetSpawned, mDegrade, mUpsert, mQualify, mRunAgent]) m.mockReset();
  mAccountContacts.mockResolvedValue([{ contactId: 'old1', apolloContactId: 'apc_old' }]); // 1 tried (< cap 3)
  mBench.mockResolvedValue([]); // no bench candidates by default — bench-first tests set their own
  mUpsert.mockResolvedValue({ id: 'new_uuid' });
  mSetSpawned.mockResolvedValue(1);
  mDegrade.mockResolvedValue(1);
});

describe('recyclePhase — multi-thread recycle', () => {
  it('SPAWN: sources + qualifies a sibling → upsert, CAS-link old→new, emit; ledger recycle_spawned; posts on old card', async () => {
    mPending.mockResolvedValue([pc()]);
    mRunAgent.mockResolvedValue(sourcedPool());
    mQualify.mockResolvedValue([pursueLead()]);
    const coord = fakeCoord();
    const ctx = makeRunContext();
    const res = await recyclePhase(ctx, coord as never);
    expect(res.spawned).toBe(1);
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ apollo_contact_id: 'apc_new', account_id: 'acct1', status: 'qualified' }));
    expect(mSetSpawned).toHaveBeenCalledWith('old1', 'new_uuid'); // old→new link is the CAS barrier
    expect(res.pursued[0]).toMatchObject({ contactUuid: 'new_uuid', contact: { apolloContactId: 'apc_new', title: 'VP Revenue Operations' } });
    expect(res.accounts[0]).toMatchObject({ ref: 'recycle:old1', triggerSignal: 'FRESH partnership' });
    expect(ctx.exhaustionLedger).toEqual([{ branch: 'recycle', outcome: 'recycle_spawned', account: 'Northwind Labs', accountTier: 'B', contactRole: 'VP Revenue Operations' }]);
    expect(coord.postWork).toHaveBeenCalledWith('iss_1', expect.stringContaining('Recycled'), expect.stringContaining('Pat L.'));
  });

  it('passes the auto-fire config flag through to the pending query', async () => {
    mPending.mockResolvedValue([]);
    await recyclePhase(makeRunContext({ config: { ...makeRunContext().config, multithreadAutoFire: false } }), fakeCoord() as never);
    expect(mPending).toHaveBeenCalledWith(false);
  });

  it('CAP: an account at the cap parks WITHOUT spending Apollo (no source, no qualify) + self-sentinel + ledger', async () => {
    mPending.mockResolvedValue([pc()]);
    mAccountContacts.mockResolvedValue([{ contactId: 'a' }, { contactId: 'b' }, { contactId: 'c' }]); // 3 = cap
    const ctx = makeRunContext();
    const res = await recyclePhase(ctx, fakeCoord() as never);
    expect(res.parked).toBe(1);
    expect(mRunAgent).not.toHaveBeenCalled(); // no Apollo spend
    expect(mQualify).not.toHaveBeenCalled();
    expect(mSetSpawned).toHaveBeenCalledWith('old1', 'old1'); // self-sentinel marks it resolved
    expect(ctx.exhaustionLedger).toEqual([{ branch: 'recycle', outcome: 'recycle_account_capped', account: 'Northwind Labs', accountTier: 'B' }]);
  });

  it('NO-SEAT (gesture path): recycleContact finds nothing → degrade to Timeout (board + ledger), no sibling', async () => {
    mPending.mockResolvedValue([pc({ status: 'multithread_spawned' })]);
    mRunAgent.mockResolvedValue({ accounts: [], contacts: [], keyInsights: [] }); // no seat
    const coord = fakeCoord();
    const ctx = makeRunContext();
    const res = await recyclePhase(ctx, coord as never);
    expect(res.degraded).toBe(1);
    expect(res.spawned).toBe(0);
    expect(mDegrade).toHaveBeenCalledWith('old1', expect.any(String), 2); // re-engage clock + the stored window
    expect(coord.transition).toHaveBeenCalledWith('iss_1', 'Timeout');
    expect(coord.addLabel).toHaveBeenCalledWith('iss_1', 'timeout');
    expect(ctx.exhaustionLedger).toEqual([{ branch: 'recycle', outcome: 'recycle_no_contact', account: 'Northwind Labs', accountTier: 'B' }]);
  });

  it('NO-SEAT (auto-fire path, closed_no_response): parks via self-sentinel — never re-opens a closed contact', async () => {
    mPending.mockResolvedValue([pc({ status: 'closed_no_response', tier: 'A' })]);
    mRunAgent.mockResolvedValue({ accounts: [], contacts: [], keyInsights: [] });
    const coord = fakeCoord();
    const ctx = makeRunContext();
    const res = await recyclePhase(ctx, coord as never);
    expect(res.parked).toBe(1);
    expect(mDegrade).not.toHaveBeenCalled(); // an already-closed contact is NOT degraded to Timeout
    expect(mSetSpawned).toHaveBeenCalledWith('old1', 'old1');
    expect(coord.transition).not.toHaveBeenCalled();
  });

  it('NO-QUALIFY: a new seat is found but the AE discards it (no fresh trigger) → fails closed like no-seat', async () => {
    mPending.mockResolvedValue([pc()]);
    mRunAgent.mockResolvedValue(sourcedPool());
    mQualify.mockResolvedValue([]); // AE discarded the sibling
    const ctx = makeRunContext();
    const res = await recyclePhase(ctx, fakeCoord() as never);
    expect(res.spawned).toBe(0);
    expect(res.degraded).toBe(1); // gesture path → degrade
    expect(mDegrade).toHaveBeenCalled();
  });

  it('a below-threshold pursue is NOT spawned (code owns the gate) → fails closed', async () => {
    mPending.mockResolvedValue([pc()]);
    mRunAgent.mockResolvedValue(sourcedPool());
    mQualify.mockResolvedValue([pursueLead('apc_new', 10)]); // pursue but score 10 < minScoreToPursue
    const res = await recyclePhase(makeRunContext(), fakeCoord() as never);
    expect(res.spawned).toBe(0);
    expect(res.degraded).toBe(1);
  });

  it('a spawn CAS-loss (a concurrent nightly already recycled) → not emitted, not counted', async () => {
    mPending.mockResolvedValue([pc()]);
    mRunAgent.mockResolvedValue(sourcedPool());
    mQualify.mockResolvedValue([pursueLead()]);
    mSetSpawned.mockResolvedValue(0); // concurrent recycle won the CAS
    const ctx = makeRunContext();
    const res = await recyclePhase(ctx, fakeCoord() as never);
    expect(res.spawned).toBe(0);
    expect(res.pursued).toEqual([]);
    expect(ctx.exhaustionLedger).toEqual([]); // no spawn ledger on a lost CAS
  });

  it('an account-contacts read failure HOLDS the pending (no resolve, retries next run) — never blind-recycles', async () => {
    mPending.mockResolvedValue([pc()]);
    mAccountContacts.mockImplementation(() => { throw new Error('db blip'); });
    const res = await recyclePhase(makeRunContext(), fakeCoord() as never);
    expect(res).toMatchObject({ spawned: 0, degraded: 0, parked: 0 });
    expect(mRunAgent).not.toHaveBeenCalled();
    expect(mSetSpawned).not.toHaveBeenCalled(); // not resolved → stays pending
  });

  it('empty pending → no-op (no source, no qualify)', async () => {
    mPending.mockResolvedValue([]);
    const res = await recyclePhase(makeRunContext(), fakeCoord() as never);
    expect(res).toMatchObject({ spawned: 0, degraded: 0, parked: 0 });
    expect(mRunAgent).not.toHaveBeenCalled();
    expect(mQualify).not.toHaveBeenCalled();
  });

  it('picks the BEST sibling when the SDR returns several (highest score over threshold)', async () => {
    mPending.mockResolvedValue([pc()]);
    mRunAgent.mockResolvedValue({ ...sourcedPool('apc_a'), contacts: [sourcedPool('apc_a').contacts[0], { ...sourcedPool('apc_b').contacts[0], apolloContactId: 'apc_b' }] });
    mQualify.mockResolvedValue([pursueLead('apc_a', 65), pursueLead('apc_b', 90)]);
    const res = await recyclePhase(makeRunContext(), fakeCoord() as never);
    expect(res.spawned).toBe(1);
    expect(res.pursued[0]!.contact.apolloContactId).toBe('apc_b'); // the higher score wins
  });

  it('two pendings at DIFFERENT accounts → both spawn with distinct refs + distinct old→new links (no cross-wire)', async () => {
    mPending.mockResolvedValue([
      pc(),
      pc({ contactId: 'old2', accountId: 'acct2', linearIssueId: 'iss_2', account: { companyName: 'Harbor Ledger', domain: 'harborledger.example', vertical: 'fintech', accountIdentity: 'harborledger.example', triggerSignal: 'old2', icpFitRationale: 'fit' } }),
    ]);
    mRunAgent.mockResolvedValueOnce(sourcedPool('apc_a')).mockResolvedValueOnce(sourcedPool('apc_b'));
    mQualify.mockResolvedValue([pursueLead('apc_a'), pursueLead('apc_b')]);
    mUpsert.mockResolvedValueOnce({ id: 'uuid_a' }).mockResolvedValueOnce({ id: 'uuid_b' });
    const res = await recyclePhase(makeRunContext(), fakeCoord() as never);
    expect(res.spawned).toBe(2);
    expect(mSetSpawned).toHaveBeenCalledWith('old1', 'uuid_a');
    expect(mSetSpawned).toHaveBeenCalledWith('old2', 'uuid_b'); // no cross-link
    expect(res.accounts.map((a) => a.ref).sort()).toEqual(['recycle:old1', 'recycle:old2']);
  });

  it('two pendings at the SAME account → only ONE recycles this run (serial; one Apollo spend; the other drains later)', async () => {
    mPending.mockResolvedValue([pc(), pc({ contactId: 'old2', linearIssueId: 'iss_2' })]); // both acct1
    mRunAgent.mockResolvedValue(sourcedPool());
    mQualify.mockResolvedValue([pursueLead()]);
    const res = await recyclePhase(makeRunContext(), fakeCoord() as never);
    expect(res.spawned).toBe(1);
    expect(mRunAgent).toHaveBeenCalledTimes(1); // one spend for the account this run
    expect(mSetSpawned).toHaveBeenCalledTimes(1);
    expect(mSetSpawned).toHaveBeenCalledWith('old1', 'new_uuid'); // old2 left untouched → re-scanned next run
  });

  it('the cap counts DISTINCT contacts, not campaign_state rows (a contact with multiple rows counts once)', async () => {
    mPending.mockResolvedValue([pc()]);
    mAccountContacts.mockResolvedValue([{ contactId: 'a' }, { contactId: 'a' }, { contactId: 'b' }, { contactId: 'b' }]); // 4 rows, 2 distinct < cap 3
    mRunAgent.mockResolvedValue(sourcedPool());
    mQualify.mockResolvedValue([pursueLead()]);
    const res = await recyclePhase(makeRunContext(), fakeCoord() as never);
    expect(res.spawned).toBe(1); // NOT parked — 2 distinct < 3
    expect(mRunAgent).toHaveBeenCalled();
  });

  it('a pending-query failure degrades to no recycles (no source, no qualify)', async () => {
    mPending.mockImplementation(() => { throw new Error('pending blip'); });
    const res = await recyclePhase(makeRunContext(), fakeCoord() as never);
    expect(res).toMatchObject({ spawned: 0, degraded: 0, parked: 0 });
    expect(mRunAgent).not.toHaveBeenCalled();
  });
});

describe('GTM_RECYCLE_BENCH_FIRST — bench-first promotion + freshness re-verification', () => {
  it('flag OFF (default): getBenchContactsForAccount is never called — recyclePhase sources a fresh seat as usual', async () => {
    mPending.mockResolvedValue([pc()]);
    mRunAgent.mockResolvedValue(sourcedPool());
    mQualify.mockResolvedValue([pursueLead()]);
    const res = await recyclePhase(makeRunContext(), fakeCoord() as never); // flag defaults false
    expect(mBench).not.toHaveBeenCalled();
    expect(res.spawned).toBe(1);
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ apollo_contact_id: 'apc_new' })); // the sourced seat, not a bench one
  });

  it('CURRENT verdict WITH evidence (no fresh trigger, but a whyNow) → promotes on the stored account trigger, ONE agent call only (no fresh Apollo source)', async () => {
    mPending.mockResolvedValue([pc()]);
    mBench.mockResolvedValue([benchCandidate()]);
    mRunAgent.mockResolvedValueOnce({ status: 'current', whyNow: 'still the live driver' }); // no triggerSignal means "unchanged"
    mQualify.mockResolvedValue([pursueLead('apc_bench', 85)]);
    const coord = fakeCoord();
    const res = await recyclePhase(withBenchFirst(), coord as never);
    expect(res.spawned).toBe(1);
    expect(mRunAgent).toHaveBeenCalledTimes(1); // freshness check only — recycleContact never runs
    expect(mRunAgent).toHaveBeenCalledWith(expect.objectContaining({ resultSchema: BenchFreshnessResultSchema, agent: 'sdr' }));
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ apollo_contact_id: 'apc_bench', account_id: 'acct1', status: 'qualified' }));
    expect(mSetSpawned).toHaveBeenCalledWith('old1', 'new_uuid'); // old (closed) → the promoted bench contact's own uuid
    expect(res.pursued[0]).toMatchObject({ contactUuid: 'new_uuid', contact: { apolloContactId: 'apc_bench' } });
    // the SAME "sourced a new contact" note the existing recycle path posts for a fresh seat — mirrored, not invented
    expect(coord.postWork).toHaveBeenCalledWith('iss_1', expect.stringContaining('Recycled'), expect.any(String));
    // the account's trigger falls back to the STORED one (verdict omitted its own)
    expect(res.accounts[0]).toMatchObject({ triggerSignal: 'old funding round' });
  });

  it('a bare CURRENT verdict with NO evidence (no triggerSourceUrl, no whyNow) is unusable — indistinguishable from a salvaged early ' +
      'submit_result partial — falls to fresh sourcing', async () => {
    mPending.mockResolvedValue([pc()]);
    mBench.mockResolvedValue([benchCandidate()]);
    mRunAgent.mockResolvedValueOnce({ status: 'current' }).mockResolvedValueOnce(sourcedPool());
    mQualify.mockResolvedValue([pursueLead()]);
    const ctx = withBenchFirst();
    const res = await recyclePhase(ctx, fakeCoord() as never);
    expect(res.spawned).toBe(1);
    expect(mRunAgent).toHaveBeenCalledTimes(2); // freshness check + the fresh-sourcing fallback
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ apollo_contact_id: 'apc_new' })); // NOT the bench contact
    expect(ctx.runLog.some((g) => g.message.includes('bench candidate stale — sourced fresh seat'))).toBe(true);
  });

  it('REFRESHED verdict → promotes on the FRESHER trigger the check found (never the stale stored one), and cites the ' +
      'fresh triggerSourceUrl in sources ALONGSIDE (never replacing) the bench contact\'s pre-existing evidence', async () => {
    mPending.mockResolvedValue([pc()]);
    mBench.mockResolvedValue([benchCandidate()]);
    mRunAgent.mockResolvedValueOnce({ status: 'refreshed', triggerSignal: 'NEW partnership announced', triggerSourceUrl: 'https://news.example.com/x' });
    mQualify.mockResolvedValue([pursueLead('apc_bench', 85)]);
    const res = await recyclePhase(withBenchFirst(), fakeCoord() as never);
    expect(res.spawned).toBe(1);
    expect(mRunAgent).toHaveBeenCalledTimes(1);
    expect(res.accounts[0]).toMatchObject({ triggerSignal: 'NEW partnership announced' });
    const poolArg = mQualify.mock.calls[0]![1] as { contacts: Array<Record<string, unknown>> };
    const promoted = poolArg.contacts.find((c) => c.apolloContactId === 'apc_bench')!;
    expect(promoted.sources).toEqual([
      { label: 'NEW partnership announced', url: 'https://news.example.com/x' }, // the fresh evidence, cited
      { label: 'src', url: 'https://example.com/src' }, // the bench contact's original sources, still present
    ]);
  });

  it('a REFRESHED verdict with NO triggerSignal is unusable (never falls back to the stale stored one) → falls to fresh sourcing', async () => {
    mPending.mockResolvedValue([pc()]);
    mBench.mockResolvedValue([benchCandidate()]);
    mRunAgent.mockResolvedValueOnce({ status: 'refreshed' }).mockResolvedValueOnce(sourcedPool());
    mQualify.mockResolvedValue([pursueLead()]);
    const ctx = withBenchFirst();
    const res = await recyclePhase(ctx, fakeCoord() as never);
    expect(mRunAgent).toHaveBeenCalledTimes(2); // freshness check + the fresh-sourcing fallback
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ apollo_contact_id: 'apc_new' })); // NOT the bench contact
    expect(ctx.runLog.some((g) => g.message.includes('bench candidate stale — sourced fresh seat'))).toBe(true);
  });

  it('STALE verdict → never promotes; falls through to the existing fresh-sourcing path with a gap line naming why', async () => {
    mPending.mockResolvedValue([pc()]);
    mBench.mockResolvedValue([benchCandidate()]);
    mRunAgent.mockResolvedValueOnce({ status: 'stale' }).mockResolvedValueOnce(sourcedPool());
    mQualify.mockResolvedValue([pursueLead()]);
    const ctx = withBenchFirst();
    const res = await recyclePhase(ctx, fakeCoord() as never);
    expect(res.spawned).toBe(1);
    expect(mRunAgent).toHaveBeenCalledTimes(2);
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ apollo_contact_id: 'apc_new' }));
    expect(ctx.runLog.some((g) => g.message.includes('bench candidate stale — sourced fresh seat'))).toBe(true);
  });

  it('a verification-step THROW is treated exactly like stale — falls to fresh sourcing, never promotes unverified', async () => {
    mPending.mockResolvedValue([pc()]);
    mBench.mockResolvedValue([benchCandidate()]);
    mRunAgent.mockImplementationOnce(() => { throw new Error('agent timed out'); }).mockResolvedValueOnce(sourcedPool());
    mQualify.mockResolvedValue([pursueLead()]);
    const ctx = withBenchFirst();
    const res = await recyclePhase(ctx, fakeCoord() as never);
    expect(res.spawned).toBe(1);
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ apollo_contact_id: 'apc_new' }));
    expect(ctx.runLog.some((g) => g.message.includes('bench freshness check failed'))).toBe(true);
    expect(ctx.runLog.some((g) => g.message.includes('bench candidate stale — sourced fresh seat'))).toBe(true);
  });

  it('NO bench candidates at the account → no freshness check spent; falls to fresh sourcing with a gap line', async () => {
    mPending.mockResolvedValue([pc()]);
    mBench.mockResolvedValue([]);
    mRunAgent.mockResolvedValueOnce(sourcedPool());
    mQualify.mockResolvedValue([pursueLead()]);
    const ctx = withBenchFirst();
    const res = await recyclePhase(ctx, fakeCoord() as never);
    expect(res.spawned).toBe(1);
    expect(mRunAgent).toHaveBeenCalledTimes(1); // sourcing only — no freshness check ran (nothing to verify)
    expect(ctx.runLog.some((g) => g.message.includes('no bench — sourced fresh seat'))).toBe(true);
  });

  it('EXCLUDES a bench candidate already tried at the account (the SAME account_contacts_tried guard) → falls to fresh sourcing', async () => {
    mPending.mockResolvedValue([pc()]);
    mAccountContacts.mockResolvedValue([{ contactId: 'old1', apolloContactId: 'apc_old' }, { contactId: 'bench1', apolloContactId: 'apc_bench' }]);
    mBench.mockResolvedValue([benchCandidate()]); // the only bench candidate IS the already-tried one
    mRunAgent.mockResolvedValueOnce(sourcedPool());
    mQualify.mockResolvedValue([pursueLead()]);
    const res = await recyclePhase(withBenchFirst(), fakeCoord() as never);
    expect(res.spawned).toBe(1);
    expect(mRunAgent).toHaveBeenCalledTimes(1); // no freshness check — the only candidate was excluded up front
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ apollo_contact_id: 'apc_new' }));
  });

  it('picks the best UNTRIED candidate when the bench query returns several (first non-excluded, already score-ordered)', async () => {
    mPending.mockResolvedValue([pc()]);
    mAccountContacts.mockResolvedValue([{ contactId: 'old1', apolloContactId: 'apc_old' }, { contactId: 'triedbench', apolloContactId: 'apc_tried' }]);
    mBench.mockResolvedValue([benchCandidate({ contactId: 'triedbench', apolloContactId: 'apc_tried', score: 90 }), benchCandidate({ score: 72 })]); // best is tried; 2nd is untried
    mRunAgent.mockResolvedValueOnce({ status: 'current', whyNow: 'still the live driver' });
    mQualify.mockResolvedValue([pursueLead('apc_bench', 85)]);
    const res = await recyclePhase(withBenchFirst(), fakeCoord() as never);
    expect(res.spawned).toBe(1);
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ apollo_contact_id: 'apc_bench' })); // NOT apc_tried
  });

  it('a bench candidate with a BLANK full_name (getBenchContactsForAccount defaults a missing DB value to \'\') is skipped — ' +
      'never promoted as a "there" placeholder written back over the contacts row / card title / greeting; falls through to ' +
      'the next-best candidate', async () => {
    mPending.mockResolvedValue([pc()]);
    // the blank-named candidate is BEST-scored + would be `.find()`'s first hit if not filtered — proves the skip,
    // not just "the only candidate happened to have a name".
    mBench.mockResolvedValue([benchCandidate({ contactId: 'blank1', apolloContactId: 'apc_blank', fullName: '', score: 90 }), benchCandidate({ score: 72 })]);
    mRunAgent.mockResolvedValueOnce({ status: 'current', whyNow: 'still the live driver' });
    mQualify.mockResolvedValue([pursueLead('apc_bench', 85)]);
    const res = await recyclePhase(withBenchFirst(), fakeCoord() as never);
    expect(res.spawned).toBe(1);
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ apollo_contact_id: 'apc_bench' })); // the non-blank candidate
    expect(mUpsert).not.toHaveBeenCalledWith(expect.objectContaining({ apollo_contact_id: 'apc_blank' }));
  });

  it('a bench-lookup DB failure falls through to fresh sourcing (never blind-promotes) with its own gap line', async () => {
    mPending.mockResolvedValue([pc()]);
    mBench.mockImplementation(() => { throw new Error('db blip'); });
    mRunAgent.mockResolvedValueOnce(sourcedPool());
    mQualify.mockResolvedValue([pursueLead()]);
    const ctx = withBenchFirst();
    const res = await recyclePhase(ctx, fakeCoord() as never);
    expect(res.spawned).toBe(1);
    expect(mUpsert).toHaveBeenCalledWith(expect.objectContaining({ apollo_contact_id: 'apc_new' }));
    expect(ctx.runLog.some((g) => g.message.includes('bench lookup failed'))).toBe(true);
  });

  it('CAP DISCIPLINE: an account already at the cap parks WITHOUT even querying bench (the cap gate runs first)', async () => {
    mPending.mockResolvedValue([pc()]);
    // 3 distinct tried contacts = the cap — one of them (bench-origin) proves the cap counts a promoted-then-
    // ignited bench contact exactly like a sourced one, with no special-casing needed.
    mAccountContacts.mockResolvedValue([{ contactId: 'a' }, { contactId: 'bench-origin' }, { contactId: 'c' }]);
    const res = await recyclePhase(withBenchFirst(), fakeCoord() as never);
    expect(res.parked).toBe(1);
    expect(mBench).not.toHaveBeenCalled();
    expect(mRunAgent).not.toHaveBeenCalled();
  });

  it('the promoted bench contact carries its insights/sources/whyNow into the shared AE pass, same as a sourced seat', async () => {
    mPending.mockResolvedValue([pc()]);
    mBench.mockResolvedValue([benchCandidate({ insights: ['bench insight'], sources: [{ label: 'bench src', url: 'https://bench.example.com' }] })]);
    mRunAgent.mockResolvedValueOnce({ status: 'refreshed', triggerSignal: 'fresh', whyNow: 'window closes soon' });
    mQualify.mockResolvedValue([pursueLead('apc_bench', 85)]);
    await recyclePhase(withBenchFirst(), fakeCoord() as never);
    const poolArg = mQualify.mock.calls[0]![1] as { contacts: Array<Record<string, unknown>> };
    const promoted = poolArg.contacts.find((c) => c.apolloContactId === 'apc_bench')!;
    expect(promoted).toMatchObject({ insights: ['bench insight'], sources: [{ label: 'bench src', url: 'https://bench.example.com' }], whyNow: 'window closes soon', hasEmail: true });
  });
});

describe('recycleContact — code-side exclusion + currency guard', () => {
  it('drops any returned contact whose apolloContactId is excluded (belt-and-suspenders), keeps the rest', async () => {
    mRunAgent.mockResolvedValue({
      accounts: sourcedPool().accounts,
      contacts: [{ ...sourcedPool('apc_old').contacts[0], apolloContactId: 'apc_old' }, sourcedPool('apc_new').contacts[0]],
      keyInsights: [],
    });
    const pool = await recycleContact(makeRunContext(), pc() as never, ['apc_old']);
    expect(pool!.contacts.map((c) => c.apolloContactId)).toEqual(['apc_new']);
  });

  it('returns null when every returned contact is excluded or trigger-less', async () => {
    mRunAgent.mockResolvedValue({
      accounts: sourcedPool().accounts,
      contacts: [{ ...sourcedPool('apc_old').contacts[0], apolloContactId: 'apc_old' }, { ...sourcedPool('apc_x').contacts[0], apolloContactId: 'apc_x', triggerSignal: '  ' }],
      keyInsights: [],
    });
    expect(await recycleContact(makeRunContext(), pc() as never, ['apc_old'])).toBeNull();
  });

  it('returns null (no Apollo) when the account has neither a name nor a domain to scope to', async () => {
    const res = await recycleContact(makeRunContext(), pc({ account: { companyName: '', domain: null } }) as never, []);
    expect(res).toBeNull();
    expect(mRunAgent).not.toHaveBeenCalled();
  });

  it('a runAgent throw degrades to null (caller fails closed), never bubbles', async () => {
    mRunAgent.mockImplementation(() => { throw new Error('agent died'); });
    expect(await recycleContact(makeRunContext(), pc() as never, [])).toBeNull();
  });

  it('passes the exclusion list into the agent input (the prompt contract, not just the code-side filter)', async () => {
    mRunAgent.mockResolvedValue(sourcedPool());
    await recycleContact(makeRunContext(), pc() as never, ['apc_old', 'apc_x']);
    expect(mRunAgent).toHaveBeenCalledWith(expect.objectContaining({ input: expect.stringContaining('apc_old') }));
  });

  // The SDR prompt tells the SDR its knowledge includes the injected `audiencesDoc`; this callsite must
  // actually carry it (no prompt mention without the field).
  it('threads the real audiencesDoc doc into the recycle sourcing input', async () => {
    mRunAgent.mockResolvedValue(sourcedPool());
    await recycleContact(makeRunContext(), pc() as never, []);
    const input = JSON.parse((mRunAgent.mock.calls[0]![0] as { input: string }).input);
    expect(typeof input.audiencesDoc).toBe('string');
    expect(input.audiencesDoc.length).toBeGreaterThan(0);
    expect(input.audiencesDoc).toContain('How agents use this file');
  });
});
