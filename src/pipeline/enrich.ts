// Nightly step: Enrich (gated, PM-owned, no subagent; every spend goes through the credit budget).
//
// For A-tier leads that need an email, route every spend through the credit gate. Default budget
// is 0 ⇒ nothing is enriched, everything is queued for the operator's morning approval, ZERO
// Apollo enrich calls, ZERO credits. This is the Phase A invariant — no spend by construction.
//
// EAGER REVEAL (GTM_EAGER_REVEAL — config.eagerReveal): Phase C only. For an operator with spare
// monthly Apollo credits who wants EVERY sourced contact's email pulled overnight, not just A-tier
// email-channel leads at on-demand approval time (approvals.ts resolveRecipientEmail). When
// phaseFlag === 'C' AND eagerReveal is on, the need-set widens to ANY lead — any tier, any channel — that (a) has an Apollo id, (b) hasEmail !== false
// (Apollo's own has-an-address flag; false means a match attempt is pointless — no approval can
// conjure an address Apollo doesn't sell), and (c) has no work_email already on file. Spend runs
// against its OWN budget (eagerRevealRunBudget) instead of nightlyEnrichmentBudgetCredits so the two
// rollout knobs tune independently; every other gate — reserve/confirm/release through
// ctx.creditAccountant, over-budget → queuedForApproval, no-match → release — is UNCHANGED. Flag off
// (or any phase but C) falls straight back through to the exact legacy path below: byte-identical.

import type { RunContext, QualifiedLead, EnrichResult } from './types';
import { enrichEmail } from '../integrations/apollo';
import { getContactIdsWithWorkEmail, setContactRevealedIdentity } from '../integrations/supabase';
import { gap, errMsg } from './util';

export async function enrich(ctx: RunContext, leads: QualifiedLead[]): Promise<EnrichResult> {
  const perEmail = ctx.config.enrichmentCostPerEmailCredit;
  const eagerMode = ctx.phaseFlag === 'C' && ctx.config.eagerReveal;

  let candidates: QualifiedLead[];
  let budget: number;
  if (eagerMode) {
    // hasEmail === false: Apollo has NO address to sell for this contact at all. Queuing it for
    // approval would be a dead end (the operator can't approve their way to an address that doesn't
    // exist), so these are skipped outright — never queued — but still COUNTED so the brief's gap
    // section reflects reality instead of the backlog silently looking smaller than it is.
    const noAddressCount = leads.filter((l) => l.contact.apolloContactId && l.contact.hasEmail === false).length;
    if (noAddressCount > 0) {
      ctx.runLog.push(
        gap(
          'enrich',
          `eager reveal: skipped ${noAddressCount} contact(s) with no Apollo-sellable address (hasEmail=false) — not queued, no match possible`,
        ),
      );
    }
    candidates = leads.filter((l) => l.contact.apolloContactId && l.contact.hasEmail !== false);
    budget = ctx.config.eagerRevealRunBudget;
  } else {
    // One ticket per company (GTM_ACCOUNT_TICKETS): on the LEGACY path a benched secondary is
    // excluded — it has no ticket/draft chain (pipeline.ts filters it out before draft), so queuing it for
    // approval would strand an approve_to_enrich nothing downstream ever consumes. EAGER mode above
    // deliberately INCLUDES benched leads: eager mode wants an email for every sourced contact, the
    // reveal persists to contacts.work_email (the bench contact's whole contribution to its account
    // ticket), and multithread/recycle later consumes it without a second spend. Flag off ⇒ no lead is
    // ever benched, so this filter is a no-op.
    candidates = leads.filter((l) => !l.benched && l.tier === 'A' && l.enrichmentNeed === 'needed');
    budget = ctx.config.nightlyEnrichmentBudgetCredits;
  }

  // Batch-check who already holds a revealed work_email — mirrors stage.ts's deriveEmailEnrichmentStatus
  // read (same getContactIdsWithWorkEmail call), on BOTH paths: without it a legacy-path A-tier contact
  // already holding a work_email could be re-revealed — a second credit spend AND a second identical PM
  // reveal comment on the same ticket — because enrichmentNeed is the AE's advisory guess, not a fact; see the docblock on postRevealsToTickets in
  // orchestrator/ticket-lifecycle.ts, which depends on EVERY path excluding on-file contacts from
  // `need`). Skip the read entirely when there's nothing to check (empty candidates — common on the
  // legacy path when nothing is A-tier/needed). Fail CLOSED (not open) on a read error: an unreadable
  // on-file set sits directly upstream of REAL SPEND — treating "none on file" as the fallback would
  // re-reveal every contact the CRM already holds an address for, up to the full budget, silently and
  // repeatedly if the read keeps failing. Queue every candidate instead: an over-ask the operator can
  // see and reject, never a silent re-spend.
  let onFileIds: Map<string, string | null>;
  if (candidates.length === 0) {
    onFileIds = new Map();
  } else {
    try {
      onFileIds = await getContactIdsWithWorkEmail(candidates.map((l) => l.contact.apolloContactId));
    } catch (e) {
      ctx.runLog.push(
        gap(
          'enrich',
          `work-email-on-file read failed — queuing all ${candidates.length} candidate(s) rather than risk re-spending on already-revealed addresses: ${errMsg(e)}`,
        ),
      );
      return {
        enriched: [],
        queuedForApproval: candidates.map((l) => ({ apolloContactId: l.contact.apolloContactId, creditsRequested: perEmail })),
        creditsSpentTotal: 0,
      };
    }
  }
  const need = candidates.filter((l) => !onFileIds.has(l.contact.apolloContactId));

  // Phase A / default: budget 0 → queue everything, spend nothing. Also covers an eager run budget
  // deliberately set to 0 (eager mode still widens the need-set; it just doesn't spend on it).
  if (budget <= 0) {
    return {
      enriched: [],
      queuedForApproval: need.map((l) => ({ apolloContactId: l.contact.apolloContactId, creditsRequested: perEmail })),
      creditsSpentTotal: 0,
    };
  }

  // budget > 0 (Phase C): gated enrichment up to BOTH the local enrich budget AND the shared Apollo
  // credit budget (per-run + monthly). Routing through ctx.creditAccountant means PM email-reveal spend
  // is metered by the same ceilings as agent Apollo spend, writes the same ledger (no separate write,
  // no double-count), and respects the fail-closed monthly cap.
  const enriched: EnrichResult['enriched'] = [];
  const queued: EnrichResult['queuedForApproval'] = [];
  let spent = 0;
  for (const l of need) {
    if (spent + perEmail > budget) {
      // Local enrich budget exhausted → queue the rest for approval.
      queued.push({ apolloContactId: l.contact.apolloContactId, creditsRequested: perEmail });
      continue;
    }
    const chk = await ctx.creditAccountant.reserve(perEmail);
    if (!chk.allowed) {
      // Shared per-run/monthly cap exhausted (or ledger unavailable) → queue.
      queued.push({ apolloContactId: l.contact.apolloContactId, creditsRequested: perEmail });
      continue;
    }
    try {
      const r = await enrichEmail(l.contact.apolloContactId);
      if (r.email && r.creditsSpent > 0) {
        await ctx.creditAccountant.confirm(perEmail, 'people/match'); // writes ledger, counts spend
        enriched.push({ apolloContactId: l.contact.apolloContactId, email: r.email, fullName: r.fullName, creditsSpent: r.creditsSpent });
        spent += r.creditsSpent;
        // Persist the reveal now, not later: the credit is ALREADY spent, and nothing else on the nightly
        // path writes the address to contacts.work_email (only email_enrichment_status='enriched' — a
        // status flag, not the address). Without this, a nightly-enriched contact would
        // silently re-spend a SECOND credit at approval time (resolveRecipientEmail finds no work_email
        // and reveals again) or never get emailed at all. Same contract as the approval-time reveal
        // (approvals.ts resolveRecipientEmail): un-mask the real full_name from the same match too. This
        // write survives the rest of the SAME run because stage.ts's later upsertContact (onConflict
        // apollo_contact_id, same run) OMITS full_name for every contact in enrich's `enriched` set —
        // see the carve-out there — so this un-mask is never clobbered back to the masked placeholder.
        // Best-effort — a persist failure logs a gap but keeps the revealed email in `enriched` for
        // this run's draft/stage phases (which read the in-memory result, not the DB).
        if (l.contactUuid) {
          try {
            await setContactRevealedIdentity(l.contactUuid, { workEmail: r.email, fullName: r.fullName });
          } catch (e) {
            ctx.runLog.push(gap('enrich', `work_email persist failed (${l.contact.companyName}): ${errMsg(e)}`));
          }
        } else {
          // openTickets runs before enrich and stamps contactUuid on every successfully-mirrored lead; a
          // missing uuid means that mirror failed (already gapped by open-tickets) — nothing to persist against.
          ctx.runLog.push(gap('enrich', `no contactUuid to persist revealed email against (${l.contact.companyName}) — reveal held in-run only`));
        }
      } else {
        ctx.creditAccountant.release(perEmail); // no match → Apollo charges 0
        queued.push({ apolloContactId: l.contact.apolloContactId, creditsRequested: perEmail });
      }
    } catch {
      ctx.creditAccountant.release(perEmail); // failed call → no spend
      queued.push({ apolloContactId: l.contact.apolloContactId, creditsRequested: perEmail });
    }
  }
  return { enriched, queuedForApproval: queued, creditsSpentTotal: spent };
}
