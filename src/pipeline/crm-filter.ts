// CRM-aware pre-qualify filter.
//
// Before spending qualify→draft→QA agent turns, drop candidates we've already engaged. THREE authoritative
// signals, in priority order:
//   1. do_not_contact — a contact flagged permanent DNC.
//   2. IN-FLIGHT engagement — a live/parked campaign_state row OR a contact awaiting approval
//      (findInFlightContactApolloIds). This is the canonical "we're mid-conversation right now" state,
//      keyed EXACTLY on apollo_contact_id. It closes the duplicate-Touch-1 hole the ledger below misses.
//   3. a LIVE suppression hit (contacted_within_30d etc.) from the dedupe ledger written at Stage.
//
// Why (2) exists: the ledger (3) is fuzzy-keyed (linkedinUrl || "company|maskedLast") and expires at +30d, so
// a contact whose sequence outlives the window — or whose two sourcing runs disagree on the key — slips
// through and is re-sourced as net-new, burning qualify→draft→QA spend and producing a second cold Touch-1
// while a live thread exists. Signal (2) is exact + expiry-free, so it closes that path here; the staging
// layer keeps its own two backstops (campaign_state + hasDeliveredTouch1Email) for anything that still gets by.
//
// Key-based, not channel-based (for the ledger): the channel isn't assigned until qualify, so we can't filter
// per channel here. This matches the authoritative key-only suppression check at the Stage gate
// (guardrails.isSuppressed) — a contact engaged on ANY channel within the window isn't re-sourced.

import type { RunContext, CandidatePool } from './types';
import { dedupeKeyFor, gap } from './util';
import { findSuppressionBatch, findDncContactIds, findInFlightContactApolloIds } from '../integrations/supabase';

export interface CrmFilterResult {
  pool: CandidatePool;
  dropped: number;
  droppedSuppressed: number;
  droppedDnc: number;
  droppedInFlight: number;
}

export async function crmFilter(ctx: RunContext, pool: CandidatePool): Promise<CrmFilterResult> {
  if (pool.contacts.length === 0) return { pool, dropped: 0, droppedSuppressed: 0, droppedDnc: 0, droppedInFlight: 0 };

  const uniqKeys = [...new Set(pool.contacts.map((c) => dedupeKeyFor(c)))];
  const apolloIds = pool.contacts.map((c) => c.apolloContactId);

  // One round-trip each: live suppression rows + DNC-flagged contacts.
  const [hits, dncIds] = await Promise.all([findSuppressionBatch(uniqKeys), findDncContactIds(apolloIds)]);
  const suppressedKeys = new Set(hits.map((h) => h.dedupeKey));
  const dncSet = new Set(dncIds);

  // In-flight engagement — best-effort ON TOP of the two above: a failure here degrades to the prior
  // ledger+DNC behavior (a runLog gap, never a thrown filter — which would fail-open the WHOLE dedupe).
  let inFlightSet = new Set<string>();
  try {
    inFlightSet = new Set(await findInFlightContactApolloIds(apolloIds));
  } catch (e) {
    ctx.runLog.push(gap('crm-filter', `in-flight check skipped (degraded to ledger+DNC): ${e instanceof Error ? e.message : String(e)}`));
  }

  let droppedSuppressed = 0;
  let droppedDnc = 0;
  let droppedInFlight = 0;
  const keptContacts = pool.contacts.filter((c) => {
    if (dncSet.has(c.apolloContactId)) {
      droppedDnc++;
      return false;
    }
    if (inFlightSet.has(c.apolloContactId)) {
      droppedInFlight++;
      return false;
    }
    if (suppressedKeys.has(dedupeKeyFor(c))) {
      droppedSuppressed++;
      return false;
    }
    return true;
  });

  // Prune accounts no longer referenced by any kept contact (keyInsights stay run-level/unchanged).
  const keptRefs = new Set(keptContacts.map((c) => c.accountRef));
  const keptAccounts = pool.accounts.filter((a) => keptRefs.has(a.ref));

  return {
    pool: { accounts: keptAccounts, contacts: keptContacts, keyInsights: pool.keyInsights },
    dropped: droppedSuppressed + droppedDnc + droppedInFlight,
    droppedSuppressed,
    droppedDnc,
    droppedInFlight,
  };
}
