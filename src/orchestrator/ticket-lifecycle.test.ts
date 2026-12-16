// One ticket per company (GTM_ACCOUNT_TICKETS) — pins openTickets' dispatch: flag OFF opens one ticket per
// qualified lead; flag ON groups by company identity
// (pickPrimary + bench secondaries + cross-run attach + title suffix). Supabase + the Coordinator are mocked
// so the branching is exercised in isolation, matching the style of recycle.test.ts.

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mUpsertContact, mUpsertAccount, mFindActive, mFindBenched } = vi.hoisted(() => ({
  mUpsertContact: vi.fn(),
  mUpsertAccount: vi.fn(),
  mFindActive: vi.fn(),
  mFindBenched: vi.fn(),
}));
vi.mock('../integrations/supabase', () => ({
  upsertContact: mUpsertContact,
  upsertAccountByIdentity: mUpsertAccount,
  findActiveAccountTicket: mFindActive,
  findBenchedAccountContactIds: mFindBenched,
}));

import { openTickets, pickPrimary, postRevealsToTickets, REVEAL_HEADING } from './ticket-lifecycle';
import { makeRunContext, makeQualifiedLead, makeCandidateContact } from '../testkit/fixtures';
import { loadConfig } from '../config';
import type { CandidateAccount, EnrichResult, QualifiedLead } from '../pipeline/types';

const onCtx = () => makeRunContext({ config: { ...loadConfig(), accountTickets: true } });
const offCtx = () => makeRunContext({ config: { ...loadConfig(), accountTickets: false } });

const acct = (ref: string, o: Partial<CandidateAccount> = {}): CandidateAccount => ({
  ref,
  companyName: 'Northwind Labs',
  domain: 'northwind.example',
  vertical: 'B2B software',
  triggerSignal: 'launch',
  signalSource: 'apollo',
  icpFitRationale: 'fit',
  ...o,
});

function fakeCoordinator() {
  return {
    createOrGetTicketForContact: vi.fn().mockImplementation(async (contactUuid: string) => `ISSUE-${contactUuid}`),
    addLabel: vi.fn().mockResolvedValue(true),
    postWork: vi.fn().mockResolvedValue(true),
    transition: vi.fn().mockResolvedValue(undefined),
    isIssueLive: vi.fn().mockResolvedValue(true),
    updateTicketTitle: vi.fn().mockResolvedValue(true),
  };
}

beforeEach(() => {
  mUpsertContact.mockReset().mockImplementation(async (row: Record<string, unknown>) => ({ id: `cu_${row.apollo_contact_id}` }));
  mUpsertAccount.mockReset().mockImplementation(async (row: Record<string, unknown>) => ({ id: `acct_${row.domain ?? row.company_name}` }));
  mFindActive.mockReset().mockResolvedValue(null);
  mFindBenched.mockReset().mockResolvedValue(new Set());
});

describe('pickPrimary — score/tier/stability ordering', () => {
  const lead = (o: Record<string, unknown>) => makeQualifiedLead(o as never);

  it('highest score wins', () => {
    const low = lead({ score: 70, tier: 'B' });
    const high = lead({ score: 90, tier: 'B' });
    expect(pickPrimary([low, high])).toBe(high);
    expect(pickPrimary([high, low])).toBe(high);
  });

  it('a score tie breaks to the better tier letter (A beats B)', () => {
    const b = lead({ score: 80, tier: 'B' });
    const a = lead({ score: 80, tier: 'A' });
    expect(pickPrimary([b, a])).toBe(a);
    expect(pickPrimary([a, b])).toBe(a);
  });

  it('a score+tier tie keeps the FIRST lead in input order (stable)', () => {
    const first = lead({ score: 80, tier: 'A', contact: makeCandidateContact({ apolloContactId: 'first' }) });
    const second = lead({ score: 80, tier: 'A', contact: makeCandidateContact({ apolloContactId: 'second' }) });
    expect(pickPrimary([first, second])).toBe(first);
    expect(pickPrimary([second, first])).toBe(second);
  });
});

describe('openTickets — flag OFF (default): byte-identical to per-contact', () => {
  it('every lead gets its OWN ticket; no bench upserts; no active-ticket lookup at all', async () => {
    const leadA = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a1', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 90, tier: 'A' });
    const leadB = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a2', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 60, tier: 'B' });
    const coord = fakeCoordinator();
    const ctx = offCtx();

    const out = await openTickets(ctx, [leadA, leadB], coord as never, [acct('ref-a')]);

    expect(out).toHaveLength(2);
    expect(out.every((l) => l.ticketId)).toBe(true);
    expect(out.every((l) => !l.benched)).toBe(true);
    expect(coord.createOrGetTicketForContact).toHaveBeenCalledTimes(2);
    expect(mFindActive).not.toHaveBeenCalled();
    expect(mUpsertContact.mock.calls.every((c) => (c[0] as Record<string, unknown>).status === 'qualified')).toBe(true);
    // Title carries no ` (+N)` suffix — the flag-off template is untouched.
    expect(coord.createOrGetTicketForContact.mock.calls[0]![1]).not.toMatch(/\(\+\d+\)/);
  });
});

describe('openTickets — flag ON: identity grouping + primary/bench', () => {
  it('two leads at the SAME company via DIFFERENT accountRefs (same domain) fold into ONE ticket + one bench', async () => {
    const primaryLead = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a1', accountRef: 'b2b_software:northwind', companyName: 'Northwind Labs (SDR-1)' }), score: 90, tier: 'A' });
    const secondaryLead = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a2', accountRef: 'fintech:northwind', companyName: 'Northwind Labs Inc' }), score: 60, tier: 'B' });
    const accounts = [acct('b2b_software:northwind', { domain: 'northwind.example' }), acct('fintech:northwind', { domain: 'NORTHWIND.example' })];
    const coord = fakeCoordinator();
    const ctx = onCtx();

    const out = await openTickets(ctx, [primaryLead, secondaryLead], coord as never, accounts);

    expect(out).toHaveLength(2);
    const primary = out.find((l) => l.contact.apolloContactId === 'a1')!;
    const secondary = out.find((l) => l.contact.apolloContactId === 'a2')!;
    expect(primary.ticketId).toBeDefined();
    expect(primary.benched).toBeFalsy();
    expect(secondary.ticketId).toBeUndefined();
    expect(secondary.benched).toBe(true);
    expect(coord.createOrGetTicketForContact).toHaveBeenCalledTimes(1); // ONE ticket for the whole company
  });

  it('two leads at the SAME company via NAME only (no domain on either) also fold into ONE ticket', async () => {
    const primaryLead = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a1', accountRef: 'ref-x', companyName: 'Northwind Labs' }), score: 95, tier: 'A' });
    const secondaryLead = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a2', accountRef: 'ref-y', companyName: '  northwind   labs ' }), score: 55, tier: 'C' });
    const accounts = [acct('ref-x', { domain: undefined }), acct('ref-y', { domain: undefined, companyName: '  northwind   labs ' })];
    const coord = fakeCoordinator();

    const out = await openTickets(onCtx(), [primaryLead, secondaryLead], coord as never, accounts);

    expect(coord.createOrGetTicketForContact).toHaveBeenCalledTimes(1);
    expect(out.filter((l) => l.benched)).toHaveLength(1);
  });

  it('ticket title gains a " (+N)" suffix sized to the secondary count; a solo lead gets NO suffix', async () => {
    const primaryLead = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a1', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 95, tier: 'A' });
    const secondary1 = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a2', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 60, tier: 'B' });
    const secondary2 = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a3', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 55, tier: 'C' });
    const coord = fakeCoordinator();

    await openTickets(onCtx(), [primaryLead, secondary1, secondary2], coord as never, [acct('ref-a')]);
    expect(coord.createOrGetTicketForContact).toHaveBeenCalledWith(expect.any(String), expect.stringContaining(' (+2)'), expect.any(String), 'Sourced', expect.any(Number));

    const solo = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'solo1', accountRef: 'ref-solo', companyName: 'Solo Co' }), score: 80, tier: 'B' });
    const coord2 = fakeCoordinator();
    await openTickets(onCtx(), [solo], coord2 as never, [acct('ref-solo', { companyName: 'Solo Co', domain: 'solo.example' })]);
    expect(coord2.createOrGetTicketForContact.mock.calls[0]![1]).not.toMatch(/\(\+\d+\)/);
  });

  it('bench upsert shape: keeps score/tier/insights/account_id, status=bench — no assigned_channel/hook/enrichment fields', async () => {
    const primaryLead = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a1', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 95, tier: 'A' });
    const secondaryLead = makeQualifiedLead({
      contact: makeCandidateContact({ apolloContactId: 'a2', accountRef: 'ref-a', companyName: 'Northwind Labs', insights: ['grew headcount 20%'] }),
      score: 55,
      tier: 'C',
      disposition: 'nurture',
    });
    const coord = fakeCoordinator();

    await openTickets(onCtx(), [primaryLead, secondaryLead], coord as never, [acct('ref-a')]);

    const benchCall = mUpsertContact.mock.calls.map((c) => c[0] as Record<string, unknown>).find((row) => row.apollo_contact_id === 'a2')!;
    expect(benchCall).toMatchObject({
      apollo_contact_id: 'a2',
      score: 55,
      tier: 'C',
      disposition: 'nurture',
      insights: ['grew headcount 20%'],
      status: 'bench',
    });
    expect(benchCall.account_id).toBeTruthy();
    expect(benchCall).not.toHaveProperty('assigned_channel');
    expect(benchCall).not.toHaveProperty('assigned_hook_id');
    expect(benchCall).not.toHaveProperty('email_enrichment_status');
  });

  it('CROSS-RUN ATTACH (found): no new ticket — every lead in the group benches + ONE comment posted on the existing ticket', async () => {
    const leadA = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a1', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 90, tier: 'A' });
    mFindActive.mockResolvedValue({ contactId: 'cu_old_primary', apolloContactId: 'old_primary_apid', linearIssueId: 'ISSUE-OLD' });
    const coord = fakeCoordinator();

    const out = await openTickets(onCtx(), [leadA], coord as never, [acct('ref-a')]);

    expect(out).toHaveLength(1);
    expect(out[0]!.benched).toBe(true);
    expect(out[0]!.ticketId).toBeUndefined();
    expect(coord.createOrGetTicketForContact).not.toHaveBeenCalled();
    expect(coord.postWork).toHaveBeenCalledWith('ISSUE-OLD', expect.stringContaining('new contact(s) found at Northwind Labs'), expect.stringContaining('Score 90/100'));
    expect(mUpsertContact).toHaveBeenCalledWith(expect.objectContaining({ apollo_contact_id: 'a1', status: 'bench' }));
  });

  it('CROSS-RUN ATTACH announces only the genuinely-NEW contacts — a lead already benched on a prior night is upserted (fresh score/tier) but excluded from the comment, and the comment is skipped entirely when nobody is new', async () => {
    const leadA = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a1', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 90, tier: 'A' });
    const leadB = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a2', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 70, tier: 'B' });
    mFindActive.mockResolvedValue({ contactId: 'cu_old_primary', apolloContactId: 'old_primary_apid', linearIssueId: 'ISSUE-OLD' });
    mFindBenched.mockResolvedValue(new Set(['a1'])); // a1 was already benched+announced on a prior run
    const coord = fakeCoordinator();

    const out = await openTickets(onCtx(), [leadA, leadB], coord as never, [acct('ref-a')]);

    expect(out.every((l) => l.benched)).toBe(true); // both still bench-upserted (idempotent refresh)
    expect(mUpsertContact).toHaveBeenCalledWith(expect.objectContaining({ apollo_contact_id: 'a1', status: 'bench' }));
    expect(mUpsertContact).toHaveBeenCalledWith(expect.objectContaining({ apollo_contact_id: 'a2', status: 'bench' }));
    // ONE comment, naming only a2 (the genuinely new contact) — a1 is already-known, not re-announced.
    expect(coord.postWork).toHaveBeenCalledTimes(1);
    const [, , body] = coord.postWork.mock.calls[0]!;
    expect(body).not.toMatch(/a1/);

    // Second run: EVERYONE in the group is already benched → nothing new → the comment is skipped entirely.
    mFindBenched.mockResolvedValue(new Set(['a1', 'a2']));
    const coord2 = fakeCoordinator();
    await openTickets(onCtx(), [leadA, leadB], coord2 as never, [acct('ref-a')]);
    expect(coord2.postWork).not.toHaveBeenCalled();
  });

  it('a status-matched "existing" ticket that sweepStaleWip/holdTicket already moved off the board (Trash/Canceled/Done) is NOT trusted — falls through to opening a fresh primary ticket instead of benching onto a dead card', async () => {
    const leadA = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a1', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 90, tier: 'A' });
    mFindActive.mockResolvedValue({ contactId: 'cu_old_primary', apolloContactId: 'old_primary_apid', linearIssueId: 'ISSUE-OLD' });
    const coord = fakeCoordinator();
    coord.isIssueLive.mockResolvedValue(false); // the DB thinks it's active; Linear says it's Canceled

    const out = await openTickets(onCtx(), [leadA], coord as never, [acct('ref-a')]);

    expect(out[0]!.benched).toBeFalsy();
    expect(out[0]!.ticketId).toBeDefined(); // a FRESH primary ticket, not a bench-onto-dead-card
    expect(coord.createOrGetTicketForContact).toHaveBeenCalledTimes(1);
    expect(coord.postWork.mock.calls.every((c) => !String(c[1]).includes('new contact(s) found'))).toBe(true);
  });

  it('SELF-MATCH: a lead re-sourced after a crash finds its OWN active ticket — it is routed through the reuse path as primary (never benched onto its own card), and only genuinely-OTHER leads in the group bench', async () => {
    // 'a1' already owns an active ticket from an earlier/crashed run (findActiveAccountTicket matches ITS
    // OWN apollo_contact_id); 'a2' is a genuinely different, new contact at the same company tonight.
    const selfLead = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a1', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 40, tier: 'C' });
    const otherLead = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a2', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 95, tier: 'A' });
    mFindActive.mockResolvedValue({ contactId: 'cu_a1', apolloContactId: 'a1', linearIssueId: 'ISSUE-cu_a1' });
    const coord = fakeCoordinator();

    const out = await openTickets(onCtx(), [selfLead, otherLead], coord as never, [acct('ref-a')]);

    const outSelf = out.find((l) => l.contact.apolloContactId === 'a1')!;
    const outOther = out.find((l) => l.contact.apolloContactId === 'a2')!;
    expect(outSelf.benched).toBeFalsy();
    expect(outSelf.ticketId).toBe('ISSUE-cu_a1'); // REUSED its own ticket, not clobbered to bench
    expect(outOther.benched).toBe(true);
    expect(outOther.ticketId).toBeUndefined();
    expect(mUpsertContact.mock.calls.some((c) => (c[0] as Record<string, unknown>).apollo_contact_id === 'a1' && (c[0] as Record<string, unknown>).status === 'qualified')).toBe(true);
    expect(mUpsertContact.mock.calls.some((c) => (c[0] as Record<string, unknown>).apollo_contact_id === 'a2' && (c[0] as Record<string, unknown>).status === 'bench')).toBe(true);
    // Never bench-upserts a1 (its own ticket owner) and never posts the "new contact(s) found" attach comment.
    expect(mUpsertContact.mock.calls.every((c) => !((c[0] as Record<string, unknown>).apollo_contact_id === 'a1' && (c[0] as Record<string, unknown>).status === 'bench'))).toBe(true);
    expect(coord.postWork.mock.calls.every((c) => !String(c[1]).includes('new contact(s) found'))).toBe(true);
  });

  it('CROSS-RUN ATTACH (not found): proceeds through the normal primary/bench path (already covered by the grouping tests above)', async () => {
    mFindActive.mockResolvedValue(null);
    const leadA = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a1', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 90, tier: 'A' });
    const coord = fakeCoordinator();
    const out = await openTickets(onCtx(), [leadA], coord as never, [acct('ref-a')]);
    expect(out[0]!.ticketId).toBeDefined();
    expect(out[0]!.benched).toBeFalsy();
  });

  it('CROSS-RUN ATTACH lookup FAILURE falls back to per-lead ticketing for the WHOLE group — never drops leads', async () => {
    const leadA = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a1', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 90, tier: 'A' });
    const leadB = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a2', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 60, tier: 'B' });
    mFindActive.mockRejectedValue(new Error('db blip'));
    const coord = fakeCoordinator();
    const ctx = onCtx();

    const out = await openTickets(ctx, [leadA, leadB], coord as never, [acct('ref-a')]);

    expect(out).toHaveLength(2);
    expect(out.every((l) => l.ticketId)).toBe(true); // BOTH ticketed — nobody silently lost
    expect(out.every((l) => !l.benched)).toBe(true);
    expect(coord.createOrGetTicketForContact).toHaveBeenCalledTimes(2);
    expect(ctx.runLog.some((g) => /active-ticket lookup failed/.test(g.message))).toBe(true);
  });

  it('a pre-anchored (re-engaged/recycled) lead — contactUuid already set — bypasses grouping entirely, even when a higher-scoring net-new lead shares its company, and its FRESHLY-opened continuation ticket is never mistaken for "the existing ticket" by the net-new sibling', async () => {
    const reEngaged = makeQualifiedLead({
      contact: makeCandidateContact({ apolloContactId: 'old1', accountRef: 'ref-a', companyName: 'Northwind Labs' }),
      score: 50,
      tier: 'C',
      // Matches what the mocked upsertContact returns for apollo_contact_id 'old1' — in production these are
      // always the SAME row (recycle.ts/re-engage.ts eager-upsert this contact themselves before emitting the
      // lead, and openTicketsPerContact's own upsert resolves onConflict:apollo_contact_id to that same row).
      contactUuid: 'cu_old1',
    });
    const netNew = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a2', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 95, tier: 'A' });
    const coord = fakeCoordinator();

    // In production the pre-anchored lead's ticket is opened/reused FIRST (same run), freshly setting its
    // linear_issue_id — so findActiveAccountTicket for the net-new group's account WOULD return it as "the
    // existing ticket" if the caller didn't exclude this run's own pre-anchored contacts. Model that reality
    // instead of asserting against a mock (mFindActive→null) that hides it.
    mFindActive.mockResolvedValue({ contactId: 'cu_old1', apolloContactId: 'old1', linearIssueId: 'ISSUE-cu_old1' });

    const out = await openTickets(onCtx(), [reEngaged, netNew], coord as never, [acct('ref-a')]);

    const outReEngaged = out.find((l) => l.contact.apolloContactId === 'old1')!;
    const outNetNew = out.find((l) => l.contact.apolloContactId === 'a2')!;
    expect(outReEngaged.benched).toBeFalsy();
    expect(outReEngaged.ticketId).toBeDefined(); // gets its OWN ticket despite the lower score
    expect(outNetNew.ticketId).toBeDefined(); // sole net-new lead in its group → becomes ITS OWN primary
    expect(outNetNew.benched).toBeFalsy(); // NOT silently subsumed into old1's re-engagement continuation ticket
    expect(coord.createOrGetTicketForContact).toHaveBeenCalledTimes(2); // two separate tickets, no cross-wire
  });

  it('renders the "Contacts at this account" bench section on the primary\'s SDR post — name/title/LinkedIn per secondary, with a trigger fragment ONLY when it differs from the primary\'s', async () => {
    const primaryLead = makeQualifiedLead({
      contact: makeCandidateContact({ apolloContactId: 'a1', accountRef: 'ref-a', companyName: 'Northwind Labs', firstName: 'Primary', maskedLastName: 'P.', title: 'VP Marketing' }),
      score: 95,
      tier: 'A',
    });
    // Same trigger as the primary (both use the fixture default) — no trigger fragment expected.
    const sameSignal = makeQualifiedLead({
      contact: makeCandidateContact({ apolloContactId: 'a2', accountRef: 'ref-a', companyName: 'Northwind Labs', firstName: 'Sam', maskedLastName: 'S.', title: 'Director', linkedinUrl: 'https://linkedin.com/in/sam' }),
      score: 70,
      tier: 'B',
    });
    // A DIFFERENT trigger than the primary's — the trigger fragment must appear.
    const diffSignal = makeQualifiedLead({
      contact: makeCandidateContact({ apolloContactId: 'a3', accountRef: 'ref-a', companyName: 'Northwind Labs', firstName: 'Robin', maskedLastName: 'R.', title: 'Manager', triggerSignal: 'Raised a new funding round' }),
      score: 55,
      tier: 'C',
    });
    const coord = fakeCoordinator();

    await openTickets(onCtx(), [primaryLead, sameSignal, diffSignal], coord as never, [acct('ref-a')]);

    const sdrCall = coord.postWork.mock.calls.find((c) => c[1] === 'SDR — Sourcing')!;
    const body = sdrCall[2] as string;
    expect(body).toContain('**Contacts at this account:**');
    const lines = body.split('\n');
    const samLine = lines.find((l) => l.includes('Sam S.'))!;
    const robinLine = lines.find((l) => l.includes('Robin R.'))!;
    expect(samLine).toContain('Sam S., Director — [LinkedIn](https://linkedin.com/in/sam)');
    expect(samLine).not.toContain('trigger:'); // matches the primary's trigger → omitted
    expect(robinLine).toContain('Robin R., Manager — [LinkedIn search](');
    expect(robinLine).toContain('trigger: Raised a new funding round'); // differs from the primary's → shown
  });
});

describe('openTickets — flag ON: primaryTicketId stamping (reveal visibility)', () => {
  it('NORMAL branch: a bench secondary carries primaryTicketId pointing at the freshly-opened primary ticket; the primary itself is never stamped', async () => {
    const primaryLead = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a1', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 95, tier: 'A' });
    const secondary = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a2', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 60, tier: 'B' });
    const coord = fakeCoordinator();

    const out = await openTickets(onCtx(), [primaryLead, secondary], coord as never, [acct('ref-a')]);

    const primary = out.find((l) => l.contact.apolloContactId === 'a1')!;
    const bench = out.find((l) => l.contact.apolloContactId === 'a2')!;
    expect(bench.primaryTicketId).toBe(primary.ticketId);
    expect(primary.primaryTicketId).toBeUndefined();
  });

  it('SELF-MATCH branch: the OTHER lead in the group carries primaryTicketId pointing at the REUSED self-match ticket', async () => {
    const selfLead = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a1', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 40, tier: 'C' });
    const otherLead = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a2', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 95, tier: 'A' });
    mFindActive.mockResolvedValue({ contactId: 'cu_a1', apolloContactId: 'a1', linearIssueId: 'ISSUE-cu_a1' });
    const coord = fakeCoordinator();

    const out = await openTickets(onCtx(), [selfLead, otherLead], coord as never, [acct('ref-a')]);

    const outSelf = out.find((l) => l.contact.apolloContactId === 'a1')!;
    const outOther = out.find((l) => l.contact.apolloContactId === 'a2')!;
    expect(outOther.primaryTicketId).toBe('ISSUE-cu_a1');
    expect(outOther.primaryTicketId).toBe(outSelf.ticketId);
  });

  it('CROSS-RUN ATTACH branch: every bench lead carries primaryTicketId pointing at the EXISTING (prior-run) ticket, not a freshly-opened one', async () => {
    const leadA = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a1', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 90, tier: 'A' });
    const leadB = makeQualifiedLead({ contact: makeCandidateContact({ apolloContactId: 'a2', accountRef: 'ref-a', companyName: 'Northwind Labs' }), score: 60, tier: 'B' });
    mFindActive.mockResolvedValue({ contactId: 'cu_old_primary', apolloContactId: 'old_primary_apid', linearIssueId: 'ISSUE-OLD' });
    const coord = fakeCoordinator();

    const out = await openTickets(onCtx(), [leadA, leadB], coord as never, [acct('ref-a')]);

    expect(out.every((l) => l.primaryTicketId === 'ISSUE-OLD')).toBe(true);
    expect(coord.createOrGetTicketForContact).not.toHaveBeenCalled(); // never opened — confirms it's the EXISTING ticket
  });
});

describe('postRevealsToTickets — reveal comment + title un-mask', () => {
  const enrichResultWith = (entries: Array<{ apolloContactId: string; email: string; fullName: string | null }>): EnrichResult => ({
    enriched: entries.map((e) => ({ ...e, creditsSpent: 1 })),
    queuedForApproval: [],
    creditsSpentTotal: entries.length,
  });

  it('zero reveals this run: no-op — no comment, no title write', async () => {
    const coord = fakeCoordinator();
    const lead = makeQualifiedLead({ ticketId: 'ISSUE-1' });
    await postRevealsToTickets(coord as never, [lead], enrichResultWith([]));
    expect(coord.postWork).not.toHaveBeenCalled();
    expect(coord.updateTicketTitle).not.toHaveBeenCalled();
  });

  it("a ticketed lead's OWN reveal posts ONE REVEAL_HEADING comment on its own ticket and un-masks its title (solo — no bench suffix)", async () => {
    const lead: QualifiedLead = makeQualifiedLead({
      contact: makeCandidateContact({ apolloContactId: 'a1', companyName: 'Northwind Labs', firstName: 'Jordan', maskedLastName: 'M.' }),
      tier: 'A',
      ticketId: 'ISSUE-1',
    });
    const coord = fakeCoordinator();

    await postRevealsToTickets(coord as never, [lead], enrichResultWith([{ apolloContactId: 'a1', email: 'jordan@northwind.example', fullName: 'Jordan Miller' }]));

    expect(coord.postWork).toHaveBeenCalledTimes(1);
    expect(coord.postWork).toHaveBeenCalledWith('ISSUE-1', REVEAL_HEADING, expect.stringContaining('Jordan Miller — jordan@northwind.example'));
    const [, , body] = coord.postWork.mock.calls[0]!;
    expect(body).not.toContain('(bench)');
    expect(coord.updateTicketTitle).toHaveBeenCalledWith('ISSUE-1', '[A] Northwind Labs — Jordan Miller');
  });

  it('a match with an email but no name (fullName null) still posts the comment (masked-name fallback) but never touches the title', async () => {
    const lead: QualifiedLead = makeQualifiedLead({
      contact: makeCandidateContact({ apolloContactId: 'a1', companyName: 'Northwind Labs', firstName: 'Jordan', maskedLastName: 'M.' }),
      ticketId: 'ISSUE-1',
    });
    const coord = fakeCoordinator();

    await postRevealsToTickets(coord as never, [lead], enrichResultWith([{ apolloContactId: 'a1', email: 'jordan@northwind.example', fullName: null }]));

    expect(coord.postWork).toHaveBeenCalledWith('ISSUE-1', REVEAL_HEADING, expect.stringContaining('Jordan M. — jordan@northwind.example'));
    expect(coord.updateTicketTitle).not.toHaveBeenCalled();
  });

  it("a BENCH lead's reveal routes to primaryTicketId, is marked '(bench)', and never renames the primary's ticket", async () => {
    const primary: QualifiedLead = makeQualifiedLead({
      contact: makeCandidateContact({ apolloContactId: 'a1', companyName: 'Northwind Labs', firstName: 'Jordan', maskedLastName: 'M.' }),
      tier: 'A',
      ticketId: 'ISSUE-1',
    });
    const bench: QualifiedLead = makeQualifiedLead({
      contact: makeCandidateContact({ apolloContactId: 'a2', companyName: 'Northwind Labs', firstName: 'Sam', maskedLastName: 'S.' }),
      benched: true,
      ticketId: undefined,
      primaryTicketId: 'ISSUE-1',
    });
    const coord = fakeCoordinator();

    await postRevealsToTickets(coord as never, [primary, bench], enrichResultWith([{ apolloContactId: 'a2', email: 'sam@northwind.example', fullName: 'Sam Smith' }]));

    expect(coord.postWork).toHaveBeenCalledTimes(1);
    expect(coord.postWork).toHaveBeenCalledWith('ISSUE-1', REVEAL_HEADING, expect.stringContaining('Sam Smith — sam@northwind.example (bench)'));
    expect(coord.updateTicketTitle).not.toHaveBeenCalled(); // no reveal on the primary's OWN contact this run
  });

  it('primary + bench reveals on the SAME ticket combine into ONE comment (both lines), and the title suffix counts every bench lead routed there (revealed or not) — matching ticket-creation suffix semantics', async () => {
    const primary: QualifiedLead = makeQualifiedLead({
      contact: makeCandidateContact({ apolloContactId: 'a1', companyName: 'Northwind Labs', firstName: 'Jordan', maskedLastName: 'M.' }),
      tier: 'A',
      ticketId: 'ISSUE-1',
    });
    const benchRevealed: QualifiedLead = makeQualifiedLead({
      contact: makeCandidateContact({ apolloContactId: 'a2', companyName: 'Northwind Labs', firstName: 'Sam', maskedLastName: 'S.' }),
      benched: true,
      ticketId: undefined,
      primaryTicketId: 'ISSUE-1',
    });
    const benchUnrevealed: QualifiedLead = makeQualifiedLead({
      contact: makeCandidateContact({ apolloContactId: 'a3', companyName: 'Northwind Labs', firstName: 'Robin', maskedLastName: 'R.' }),
      benched: true,
      ticketId: undefined,
      primaryTicketId: 'ISSUE-1',
    });
    const coord = fakeCoordinator();

    await postRevealsToTickets(
      coord as never,
      [primary, benchRevealed, benchUnrevealed],
      enrichResultWith([
        { apolloContactId: 'a1', email: 'jordan@northwind.example', fullName: 'Jordan Miller' },
        { apolloContactId: 'a2', email: 'sam@northwind.example', fullName: 'Sam Smith' },
      ]),
    );

    expect(coord.postWork).toHaveBeenCalledTimes(1);
    const [, , body] = coord.postWork.mock.calls[0]!;
    expect(body).toContain('Jordan Miller — jordan@northwind.example');
    expect(body).toContain('Sam Smith — sam@northwind.example (bench)');
    expect(coord.updateTicketTitle).toHaveBeenCalledWith('ISSUE-1', '[A] Northwind Labs — Jordan Miller (+2)');
  });

  it('a bench lead with no primaryTicketId (unrouted) is skipped entirely — never posts, never throws', async () => {
    const orphanBench: QualifiedLead = makeQualifiedLead({
      contact: makeCandidateContact({ apolloContactId: 'a2', companyName: 'Northwind Labs' }),
      benched: true,
      ticketId: undefined,
    });
    const coord = fakeCoordinator();

    await postRevealsToTickets(coord as never, [orphanBench], enrichResultWith([{ apolloContactId: 'a2', email: 'x@northwind.example', fullName: 'X Y' }]));

    expect(coord.postWork).not.toHaveBeenCalled();
  });

  it('flag-off / per-contact mode: two unrelated ticketed leads each surface independently with no bench suffix', async () => {
    const leadA: QualifiedLead = makeQualifiedLead({
      contact: makeCandidateContact({ apolloContactId: 'a1', companyName: 'Northwind Labs', firstName: 'Jordan', maskedLastName: 'M.' }),
      tier: 'B',
      ticketId: 'ISSUE-1',
    });
    const leadB: QualifiedLead = makeQualifiedLead({
      contact: makeCandidateContact({ apolloContactId: 'a2', companyName: 'Other Co', firstName: 'Robin', maskedLastName: 'R.' }),
      tier: 'C',
      ticketId: 'ISSUE-2',
    });
    const coord = fakeCoordinator();

    await postRevealsToTickets(coord as never, [leadA, leadB], enrichResultWith([{ apolloContactId: 'a1', email: 'jordan@northwind.example', fullName: 'Jordan Miller' }]));

    expect(coord.postWork).toHaveBeenCalledTimes(1);
    expect(coord.postWork).toHaveBeenCalledWith('ISSUE-1', REVEAL_HEADING, expect.stringContaining('Jordan Miller — jordan@northwind.example'));
    expect(coord.updateTicketTitle).toHaveBeenCalledWith('ISSUE-1', '[B] Northwind Labs — Jordan Miller');
  });
});
