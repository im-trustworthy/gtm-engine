// Nightly step: Stage (PM).
//
// Operates ONLY on PM-approved leads (the sign-off gate lives in the Review phase). Applies the
// code gates per draft (suppression → email cap → enriched-within-budget), writes the Supabase
// mirror, and routes social to the Send Queue. Phase A: never creates a Gmail draft, and no email
// is stageable (budget 0 ⇒ no revealed address). Per-prospect Linear tickets are already created
// + signed off in Review, so Stage does not touch Linear.

import type {
  RunContext,
  EnrichResult,
  CandidateAccount,
  StageResult,
  StagedEmail,
  SocialMessage,
  Tier,
  Channel,
  GapEntry,
  ReviewedLead,
} from './types';
import { gap, errMsg, dedupeKeyFor, touchNumberOf } from './util';
import { isSuppressed } from '../guardrails/index';
import { upsertAccountByIdentity, upsertContact, appendAbLog, upsertDedupe, markContacted, getContactIdsWithWorkEmail } from '../integrations/supabase';
import { regenerateSheet } from '../integrations/sheet-generator';

export interface StageArgs {
  approved: ReviewedLead[];
  enrich: EnrichResult;
  accounts: CandidateAccount[];
}

const emptyTiers = (): Record<Tier, number> => ({ A: 0, B: 0, C: 0, D: 0 });
const emptyChannels = (): Record<Channel, number> => ({ email: 0, linkedin: 0, x: 0 });

/**
 * Derive `email_enrichment_status` from FACTS, not from the agent's `enrichmentNeed` guess.
 *
 * WHY: Apollo's free people-search returns `has_email` — "Apollo HAS an email to sell for 1 credit" —
 * which the AE can read as "email on file" and answer `not_needed`. Trusting that verbatim lands A-tier
 * email-channel leads with no address, `not_needed`, and NO entry in the enrichment queue: drafted,
 * QA'd, and permanently un-emailable. The agent keeps `enrichmentNeed`
 * as an advisory signal for the in-run enrich() budget path; the PERSISTED status is derived here:
 *   - non-email channel        → not_needed  (email is A-tier-only; no reveal is ever owed)
 *   - enriched this run        → enriched
 *   - work_email already on file → not_needed (we hold the address; nothing to buy)
 *   - otherwise                → approve_to_enrich (an email-channel lead we cannot email yet)
 */
export function deriveEmailEnrichmentStatus(args: {
  channel: Channel;
  enrichedThisRun: boolean;
  emailOnFile: boolean;
}): 'enriched' | 'not_needed' | 'approve_to_enrich' {
  if (args.channel !== 'email') return 'not_needed';
  if (args.enrichedThisRun) return 'enriched';
  if (args.emailOnFile) return 'not_needed';
  return 'approve_to_enrich';
}

export async function stage(ctx: RunContext, args: StageArgs): Promise<StageResult> {
  const gaps: GapEntry[] = [];
  const phaseA = ctx.phaseFlag === 'A';
  const revealedByContactId = new Map(args.enrich.enriched.map((e) => [e.apolloContactId, e] as const));
  const enrichedIds = new Set(revealedByContactId.keys());
  const approvedAccountRefs = new Set(args.approved.map((r) => r.lead.contact.accountRef));

  // Which approved contacts already hold a revealed work_email in the CRM (one batch read, id →
  // full_name). The upsert below rewrites email_enrichment_status on conflict, so without this a
  // re-staged contact whose email was revealed in an EARLIER run would be flipped back into the
  // approval queue. The full_name side of the map also backstops the un-mask below (see its comment)
  // for a contact revealed before THIS run — enrich()'s `enriched` set only ever covers reveals from
  // the run in progress. Fail-open to the empty map: a read failure then marks email-channel leads
  // approve_to_enrich — an over-ask the operator can see, never a silent not_needed that hides a lead
  // forever — and full_name falls all the way back to the masked default, same as before this existed.
  let emailOnFileIds = new Map<string, string | null>();
  try {
    emailOnFileIds = await getContactIdsWithWorkEmail(args.approved.map((r) => r.lead.contact.apolloContactId));
  } catch (e) {
    gaps.push(gap('stage', `work_email-on-file read failed (email-channel leads default to approve_to_enrich): ${errMsg(e)}`));
  }

  // Upsert accounts referenced by approved leads (idempotent mirror).
  let supabaseUpserts = 0;
  for (const a of args.accounts.filter((acc) => approvedAccountRefs.has(acc.ref))) {
    try {
      // upsertAccountByIdentity dedupes on the DB-generated account_identity (domain→name), so a web or intake
      // account with no Apollo id folds into its existing row instead of inserting a fresh one each run.
      await upsertAccountByIdentity({
        apollo_account_id: a.apolloAccountId ?? null,
        company_name: a.companyName,
        domain: a.domain ?? null,
        vertical: a.vertical ?? null,
        trigger_signal: a.triggerSignal,
        signal_source: a.signalSource,
        icp_fit_rationale: a.icpFitRationale,
      });
      supabaseUpserts++;
    } catch (e) {
      gaps.push(gap('stage', `account upsert failed (${a.companyName}): ${errMsg(e)}`));
    }
  }

  const emailDrafts: StagedEmail[] = [];
  const sendQueue: SocialMessage[] = [];
  let suppressionWrites = 0;

  for (const r of args.approved) {
    const lead = r.lead;
    const c = lead.contact;

    // Suppression gate (authoritative, code).
    try {
      if (await isSuppressed(dedupeKeyFor(c))) {
        gaps.push(gap('stage', `suppressed: ${c.companyName} / ${c.firstName}`));
        continue;
      }
    } catch (e) {
      gaps.push(gap('stage', `suppression check failed: ${errMsg(e)}`));
    }

    let contactUuid: string | null = null;
    try {
      const contactPayload: Record<string, unknown> = {
        apollo_contact_id: c.apolloContactId,
        full_name: `${c.firstName} ${c.maskedLastName}`,
        title: c.title,
        seniority: c.seniority ?? null,
        linkedin_url: c.linkedinUrl ?? null,
        score: lead.score,
        score_breakdown: lead.scoreBreakdown,
        tier: lead.tier,
        disposition: lead.disposition,
        assigned_channel: lead.assignedChannel,
        assigned_hook_id: lead.assignedHookId,
        // Per-lead cadence — the AE's touchPlan rides on the contact (the carrier to the operator's
        // later send); igniteOrAnchorCampaign copies it onto campaign_state at ignition. Null ⇒ engine default.
        cadence_days: lead.touchPlan?.cadenceDays ?? null,
        max_touches: lead.touchPlan?.maxTouches ?? null,
        touch_angles: lead.touchPlan?.touchAngles ?? null,
        cadence_rationale: lead.touchPlan?.cadenceRationale ?? null,
        // Re-engage window — same carrier path; copied onto campaign_state at ignition, read at exhaustion.
        re_engage_months: lead.touchPlan?.reEngageMonths ?? null,
        re_engage_rationale: lead.touchPlan?.reEngageRationale ?? null,
        // Derived from facts (channel + address-on-file + enriched-this-run) — NOT the agent's
        // enrichmentNeed, which can misread Apollo's has_email flag as "on file" (see derive fn above).
        email_enrichment_status: deriveEmailEnrichmentStatus({
          channel: lead.assignedChannel,
          enrichedThisRun: enrichedIds.has(c.apolloContactId),
          emailOnFile: emailOnFileIds.has(c.apolloContactId),
        }),
        status: 'ready_for_review',
      };
      // Eager reveal (GTM_EAGER_REVEAL): if enrich.ts revealed this contact THIS run, it already wrote
      // the un-masked real full_name via setContactRevealedIdentity — thread that SAME name through here
      // rather than leaving the masked placeholder in the payload above.
      //
      // Do NOT `delete contactPayload.full_name` to leave the column untouched: contacts.full_name is NOT
      // NULL with no default, the INSERT tuple is constraint-checked BEFORE ON CONFLICT resolution, and
      // PostgREST batch upserts union columns across rows (nulling any row missing a column) — so omitting
      // the key fails EVERY approved+revealed lead's stage upsert with "null value in column full_name
      // violates not-null constraint". Setting the real value satisfies the constraint AND keeps the
      // un-mask (never re-masks it either).
      //
      // Apollo's people/match can return an email with no name attached (r.fullName null) — that edge keeps
      // whatever `contactPayload.full_name` already holds (the masked default set above), never clobbering
      // a real name with nothing since there was no real name to begin with.
      //
      // Second fallback: `revealed` only ever covers a reveal from THIS run.
      // A contact revealed in an EARLIER run (or by an approvals-time resolveRecipientEmail reveal) is
      // excluded from enrich's need-set precisely because it already holds a work_email, so it has no
      // entry here — without this, re-staging it (e.g. a re-sourced-and-re-approved bench contact)
      // would silently re-mask an already-paid-for name straight over the persisted real one. The
      // on-file batch read above already has it (id → full_name); fall back to that before the masked
      // default.
      const revealed = revealedByContactId.get(c.apolloContactId);
      const onFileName = emailOnFileIds.get(c.apolloContactId);
      if (revealed?.fullName) contactPayload.full_name = revealed.fullName;
      else if (onFileName) contactPayload.full_name = onFileName;
      const up = await upsertContact(contactPayload);
      contactUuid = up.id;
      supabaseUpserts++;
    } catch (e) {
      gaps.push(gap('stage', `contact upsert failed (${c.companyName}): ${errMsg(e)}`));
    }

    for (const d of r.drafts) {
      if (d.channel === 'email') {
        const hasAddress = enrichedIds.has(c.apolloContactId);
        // Discovery is NOT capped: surface every email draft and let the operator decide what goes out
        // when. The rolling-7d cap is ADVISORY, not a gate. No-autonomous-send is unaffected — wouldStage is dry-run visibility only and
        // Phase A stages nothing regardless (phaseA forces it false).
        const wouldStage = !phaseA && hasAddress;
        emailDrafts.push({ apolloContactId: c.apolloContactId, subject: d.subject ?? '', variantId: d.variantId, staged: false, wouldStage });
      } else {
        sendQueue.push({ apolloContactId: c.apolloContactId, channel: d.channel, hookId: d.hookId, body: d.body });
      }
      // Log EVERY staged message — email + social (ab_log was social-only, so email A/B outcomes were
      // never tracked). One row per draft for the Analyst's per-hook/variant rate analysis.
      if (contactUuid) {
        try {
          await appendAbLog({
            contact_id: contactUuid,
            run_id: ctx.runId,
            channel: d.channel,
            hook_id: d.hookId,
            variant_id: d.variantId,
            subject: d.channel === 'email' ? d.subject ?? null : null,
            is_followup: d.isFollowup,
            touch_number: touchNumberOf(d), // 0013 per-touch axis, consistent with is_followup (false→1/true→2)
          });
        } catch (e) {
          gaps.push(gap('stage', `ab_log write failed: ${errMsg(e)}`));
        }
      }
    }

    // Suppression ledger: record this contact as contacted so future runs skip them. We write
    // on stage/queue (not only on real sends) so cross-run dedupe fires in Phase A dry-run too.
    if (contactUuid) {
      try {
        await upsertDedupe({
          dedupe_key: dedupeKeyFor(c),
          contact_id: contactUuid,
          reason: 'contacted_within_30d',
          channel: lead.assignedChannel,
          source_run_id: ctx.runId,
          expires_at: new Date(Date.parse(ctx.nowIso) + ctx.config.suppressionRecentContactDays * 86400_000).toISOString(),
        });
        await markContacted(contactUuid, ctx.nowIso);
        suppressionWrites++;
      } catch (e) {
        gaps.push(gap('stage', `suppression write failed (${c.companyName}): ${errMsg(e)}`));
      }
    }
  }

  const qualifiedByTier = emptyTiers();
  const byChannel = emptyChannels();
  for (const r of args.approved) {
    qualifiedByTier[r.lead.tier]++;
    byChannel[r.lead.assignedChannel]++;
  }

  // One-way Sheet mirror from this run's approved set (privacy: no emails on the Sheet).
  // Google not configured / no Sheet id → recorded as a gap, not a failure.
  let sheetRefreshed = false;
  try {
    await regenerateSheet({
      master: args.approved.map((r) => ({
        company: r.lead.contact.companyName,
        contact: `${r.lead.contact.firstName} ${r.lead.contact.maskedLastName}`,
        title: r.lead.contact.title,
        tier: r.lead.tier,
        channel: r.lead.assignedChannel,
        hook: r.lead.assignedHookId,
        trigger: r.lead.contact.triggerSignal,
      })),
      sendQueue: sendQueue.map((s) => ({ contact: s.apolloContactId, channel: s.channel, hook: s.hookId, body: s.body })),
      emailDraftsLog: emailDrafts.map((e) => ({ contact: e.apolloContactId, subject: e.subject, variant: e.variantId, wouldStage: e.wouldStage })),
      abLog: [],
      dashboard: [
        { metric: 'qualifiedByTier', ...qualifiedByTier },
        { metric: 'byChannel', ...byChannel },
      ],
      runLog: gaps.map((g) => ({ phase: g.phase, message: g.message, at: g.atIso })),
    });
    sheetRefreshed = true;
  } catch (e) {
    gaps.push(gap('stage', `sheet refresh skipped: ${errMsg(e)}`));
  }

  return {
    emailDrafts,
    sendQueue,
    apolloUpserts: 0,
    supabaseUpserts,
    sheetRefreshed,
    dashboard: {
      qualifiedByTier,
      byChannel,
      notes: [
        ...(suppressionWrites ? [`${suppressionWrites} contact(s) written to the 30-day suppression ledger`] : []),
        ...(emailDrafts.length
          ? [
              ctx.config.emailStagingCapEnabled
                ? `${emailDrafts.length} email draft(s) surfaced; rolling-7d cap is advisory (${ctx.config.emailCapPerRolling7Days}) — the operator chooses what sends`
                : `${emailDrafts.length} email draft(s) surfaced; no staging cap — every approved lead becomes a Gmail draft, the operator chooses what sends`,
            ]
          : []),
      ],
    },
    strategyRecs: [],
    gaps,
  };
}
