// Regression tests for the eager-reveal full_name handling.
//
// enrich.ts un-masks a contact's real full_name (setContactRevealedIdentity) the moment it eagerly (or
// legacy-) reveals a work_email — but stage.ts runs LATER IN THE SAME RUN and upserts the same row
// (onConflict apollo_contact_id). A plain upsert's ON CONFLICT DO UPDATE overwrites every supplied column,
// so writing the masked `${firstName} ${maskedLastName}` placeholder would silently clobber the real name.
//
// Omitting the key is not an option either. contacts.full_name is NOT NULL with no default; the upsert's
// INSERT tuple is constraint-checked BEFORE ON CONFLICT resolution, and PostgREST batch upserts union
// columns across rows (nulling any row missing a column) — so EVERY approved+revealed lead's stage upsert
// would fail with "null value in column full_name violates not-null constraint".
//
// THE CONTRACT: thread the revealed fullName through from enrich.ts's EnrichResult.enriched (never delete the
// key) — setting contactPayload.full_name to the REAL name when the match returned one, falling back to the
// masked default already in the payload when it didn't (Apollo can match an email with no name attached).

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mUpsertAccount, mUpsertContact, mAppendAbLog, mUpsertDedupe, mMarkContacted, mOnFile, mSuppressed, mSheet } = vi.hoisted(() => ({
  mUpsertAccount: vi.fn(),
  mUpsertContact: vi.fn(),
  mAppendAbLog: vi.fn(),
  mUpsertDedupe: vi.fn(),
  mMarkContacted: vi.fn(),
  mOnFile: vi.fn(),
  mSuppressed: vi.fn(),
  mSheet: vi.fn(),
}));
vi.mock('../integrations/supabase', () => ({
  upsertAccountByIdentity: mUpsertAccount,
  upsertContact: mUpsertContact,
  appendAbLog: mAppendAbLog,
  upsertDedupe: mUpsertDedupe,
  markContacted: mMarkContacted,
  getContactIdsWithWorkEmail: mOnFile,
}));
vi.mock('../guardrails/index', () => ({ isSuppressed: mSuppressed }));
vi.mock('../integrations/sheet-generator', () => ({ regenerateSheet: mSheet }));

import { stage } from './stage';
import { makeRunContext, makeQualifiedLead, makeCandidateContact } from '../testkit/fixtures';
import type { ReviewedLead, EnrichResult } from './types';

beforeEach(() => {
  for (const m of [mUpsertAccount, mUpsertContact, mAppendAbLog, mUpsertDedupe, mMarkContacted, mOnFile, mSuppressed, mSheet]) m.mockReset();
  mUpsertAccount.mockResolvedValue({ id: 'acct-uuid' });
  mUpsertContact.mockResolvedValue({ id: 'contact-uuid' });
  mAppendAbLog.mockResolvedValue({ id: 'ab-1' });
  mUpsertDedupe.mockResolvedValue({ id: 'd-1' });
  mMarkContacted.mockResolvedValue(undefined);
  mOnFile.mockResolvedValue(new Map());
  mSuppressed.mockResolvedValue(false);
  mSheet.mockResolvedValue(undefined);
});

const reviewedLead = (o: { apolloContactId?: string } = {}): ReviewedLead => ({
  lead: makeQualifiedLead({
    contact: makeCandidateContact({ apolloContactId: o.apolloContactId ?? 'apc_1', firstName: 'Samira', maskedLastName: 'R.' }),
  }),
  drafts: [],
  ticketId: 'iss_1',
  approved: true,
  pmReason: 'looks good',
  pmConcerns: [],
});

/** `entries` maps apolloContactId → the fullName Apollo's match returned (undefined ⇒ not enriched this
 *  run at all; null ⇒ enriched but no name on the match). */
const enrichResult = (entries: Record<string, string | null> = {}): EnrichResult => ({
  enriched: Object.entries(entries).map(([apolloContactId, fullName]) => ({ apolloContactId, email: 'real@example.com', fullName, creditsSpent: 1 })),
  queuedForApproval: [],
  creditsSpentTotal: Object.keys(entries).length,
});

describe('stage() — full_name threading for eager/legacy-reveal contacts', () => {
  it('the not-null failure shape: an enriched+approved contact reaches stage with a NON-NULL full_name equal to the revealed name (never omitted, never null)', async () => {
    const ctx = makeRunContext();
    const approved = [reviewedLead({ apolloContactId: 'apc_1' })];
    await stage(ctx, { approved, enrich: enrichResult({ apc_1: 'Samira Real Name' }), accounts: [] });

    expect(mUpsertContact).toHaveBeenCalledTimes(1);
    const payload = mUpsertContact.mock.calls[0]![0];
    expect(payload).toHaveProperty('full_name'); // never deleted — the NOT NULL constraint is never at risk
    expect(payload.full_name).toBe('Samira Real Name'); // the REAL revealed name, not the masked placeholder
    expect(payload.apollo_contact_id).toBe('apc_1');
  });

  it('a match with an email but no name (fullName: null) falls back to the masked default already in the payload — never clobbers it with nothing', async () => {
    const ctx = makeRunContext();
    const approved = [reviewedLead({ apolloContactId: 'apc_1' })];
    await stage(ctx, { approved, enrich: enrichResult({ apc_1: null }), accounts: [] });

    expect(mUpsertContact).toHaveBeenCalledTimes(1);
    const payload = mUpsertContact.mock.calls[0]![0];
    expect(payload.full_name).toBe('Samira R.'); // masked fallback — still non-null
  });

  it('flag-off / not enriched this run: unchanged — the masked full_name is written exactly as before', async () => {
    const ctx = makeRunContext();
    const approved = [reviewedLead({ apolloContactId: 'apc_2' })];
    await stage(ctx, { approved, enrich: enrichResult({}), accounts: [] });

    expect(mUpsertContact).toHaveBeenCalledTimes(1);
    const payload = mUpsertContact.mock.calls[0]![0];
    expect(payload.full_name).toBe('Samira R.');
  });

  it('mixed batch: only the enriched-this-run contact gets the revealed name, its sibling keeps the masked default', async () => {
    const ctx = makeRunContext();
    const approved = [reviewedLead({ apolloContactId: 'apc_enriched' }), reviewedLead({ apolloContactId: 'apc_plain' })];
    await stage(ctx, { approved, enrich: enrichResult({ apc_enriched: 'Real Person' }), accounts: [] });

    expect(mUpsertContact).toHaveBeenCalledTimes(2);
    const byId = Object.fromEntries(mUpsertContact.mock.calls.map((c) => [c[0].apollo_contact_id, c[0]]));
    expect(byId['apc_enriched'].full_name).toBe('Real Person');
    expect(byId['apc_plain'].full_name).toBe('Samira R.');
  });

  it('reveal visibility: a contact revealed in an EARLIER run (not in THIS run\'s enrich result, so excluded from need by getContactIdsWithWorkEmail) falls back to the on-file full_name instead of re-masking a name already paid for', async () => {
    mOnFile.mockResolvedValue(new Map([['apc_1', 'Earlier Run Real Name']]));
    const ctx = makeRunContext();
    const approved = [reviewedLead({ apolloContactId: 'apc_1' })];
    await stage(ctx, { approved, enrich: enrichResult({}), accounts: [] }); // nothing enriched THIS run

    expect(mUpsertContact).toHaveBeenCalledTimes(1);
    const payload = mUpsertContact.mock.calls[0]![0];
    expect(payload.full_name).toBe('Earlier Run Real Name'); // on-file name, never re-masked
  });

  it('a THIS-run reveal still wins over an on-file name (should never disagree, but the freshest match takes precedence)', async () => {
    mOnFile.mockResolvedValue(new Map([['apc_1', 'Stale On-File Name']]));
    const ctx = makeRunContext();
    const approved = [reviewedLead({ apolloContactId: 'apc_1' })];
    await stage(ctx, { approved, enrich: enrichResult({ apc_1: 'Fresh Reveal Name' }), accounts: [] });

    expect(mUpsertContact).toHaveBeenCalledTimes(1);
    const payload = mUpsertContact.mock.calls[0]![0];
    expect(payload.full_name).toBe('Fresh Reveal Name');
  });

  it('on-file row with no captured name (null) still falls back to the masked default, never writes null', async () => {
    mOnFile.mockResolvedValue(new Map([['apc_1', null]]));
    const ctx = makeRunContext();
    const approved = [reviewedLead({ apolloContactId: 'apc_1' })];
    await stage(ctx, { approved, enrich: enrichResult({}), accounts: [] });

    expect(mUpsertContact).toHaveBeenCalledTimes(1);
    const payload = mUpsertContact.mock.calls[0]![0];
    expect(payload.full_name).toBe('Samira R.'); // masked fallback — still non-null
  });
});
