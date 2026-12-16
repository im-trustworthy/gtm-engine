// Live-incremental Linear ticketing.
//
// One ticket per qualified prospect is OPENED at qualify and ADVANCED through Sourced → Qualified →
// Drafting → QA → PM Review → Ready for Review as each agent finishes (the PM creates a ticket per
// qualified prospect and routes it through the lifecycle as the conductor; contacts.status mirrors the
// Linear flow).
//
// Creation is idempotent via contacts.linear_issue_id (coordinator.createOrGetTicketForContact), so
// a retry/overlap reuses each prospect's ticket instead of double-creating. Every Linear call
// degrades to a no-op when Linear isn't configured (the Coordinator contract), so the pipeline
// still runs end-to-end without it.
//
// One ticket per company (GTM_ACCOUNT_TICKETS): when the flag is on, openTickets groups qualified leads by
// COMPANY IDENTITY (accountIdentity — see pipeline/account-identity.ts) instead of opening one ticket per
// lead. See openTicketsByAccount below for the full design. Flag off ⇒ openTickets opens one ticket per
// contact (openTicketsPerContact).

import type { RunContext, QualifiedLead, DraftPackage, QaResult, Draft, ScoreBreakdown, CandidateAccount, EnrichResult } from '../pipeline/types';
import type { RubricWeights, TierBands } from '../config';
import type { Coordinator } from './coordinator';
import { upsertContact, upsertAccountByIdentity, findActiveAccountTicket, findBenchedAccountContactIds } from '../integrations/supabase';
import { gap, errMsg, tierToPriority, linkedinSearchUrl } from '../pipeline/util';
import { accountIdentity } from '../pipeline/account-identity';

export function draftsText(drafts: Draft[]): string {
  return drafts
    .map((d) => {
      const sources = d.prospectSources?.length
        ? `\nsources: ${d.prospectSources.map((s) => `[${s.claim}](${s.url})`).join(' · ')}`
        : '';
      return `• ${d.channel}/${d.variantId}${d.subject ? ` — subj: ${d.subject}` : ''}\n${d.body}\nproof: ${d.proofClaimsUsed.join('; ') || '—'}${sources}`;
    })
    .join('\n\n');
}

/** Normalize a URL to a clickable https link (strip a leading http(s):// + trailing slash, then prefix). */
function httpsLink(raw: string): string {
  const bare = raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return `https://${bare}`;
}

/** A clickable LinkedIn markdown link for a contact — the real profile when we have it (free from People
 *  Search), else a derived keyword SEARCH (labeled "search", since it isn't the verified profile). */
function linkedinLink(c: { firstName: string; companyName: string; title: string; linkedinUrl?: string }): string {
  return c.linkedinUrl
    ? `[LinkedIn](${c.linkedinUrl})`
    : `[LinkedIn search](${linkedinSearchUrl(c.firstName, c.companyName, c.title)})`;
}

/**
 * Render the AE score rubric as readable prose for the ticket (never raw JSON). Each component shows as
 * `value/max` against the rubric weights (the dimension max), with one compact legend line that
 * names the components and how the letter grade falls out of the tier thresholds.
 */
function scoreBreakdownText(b: ScoreBreakdown, weights: RubricWeights, tiers: TierBands): string {
  const line =
    `ICP fit ${b.icpFit}/${weights.icpFit} · signal strength ${b.signalStrength}/${weights.signalStrength} · ` +
    `timing ${b.timing}/${weights.timing} · reachability ${b.reachability}/${weights.reachability} · ` +
    `strategic value ${b.strategicValue}/${weights.strategicValue}`;
  const legend =
    `_Each component is points/max (sums to the 0–100 score). Fit = ICP match, signal = trigger strength, ` +
    `timing = why-now, reachability = contact quality, strategic value = account upside. Grade by total: ` +
    `A ${tiers.A[0]}–${tiers.A[1]} · B ${tiers.B[0]}–${tiers.B[1]} · C ${tiers.C[0]}–${tiers.C[1]} · D ${tiers.D[0]}–${tiers.D[1]}._`;
  return `${line}\n${legend}`;
}

/**
 * Open (idempotently) tickets for this run's qualified leads and return them annotated with their ticketId
 * (+ contactUuid). Runs right after qualify, before enrich. Dispatches on config.accountTickets:
 *   - OFF (default): one ticket per qualified lead — openTicketsPerContact.
 *   - ON: one ticket per COMPANY — openTicketsByAccount (see its docstring).
 */
export async function openTickets(ctx: RunContext, leads: QualifiedLead[], coordinator: Coordinator, accounts: CandidateAccount[] = []): Promise<QualifiedLead[]> {
  return ctx.config.accountTickets
    ? openTicketsByAccount(ctx, leads, coordinator, accounts)
    : openTicketsPerContact(ctx, leads, coordinator, accounts);
}

/**
 * Primary selection within an account-identity group (one ticket per company): the
 * highest-scoring lead wins; a tie breaks to the better tier letter ('A' < 'B' < 'C' < 'D' lexically = better,
 * matching tierToPriority's ordering); a further tie keeps the FIRST lead in input order. Exported for direct
 * unit testing. Throws on an empty group — callers only ever invoke this on a non-empty Map value.
 */
export function pickPrimary(leads: QualifiedLead[]): QualifiedLead {
  let best = leads[0]!;
  for (let i = 1; i < leads.length; i++) {
    const cur = leads[i]!;
    if (cur.score > best.score || (cur.score === best.score && cur.tier < best.tier)) best = cur;
  }
  return best;
}

/**
 * Open (idempotently) a ticket per qualified lead, mirror the contact to Supabase early (so the
 * ticket-id has a row to anchor to), post the SDR + AE journey, and return the leads with ticketId
 * set. The original (pre-GTM_ACCOUNT_TICKETS) behavior — called directly when the flag is off, and reused
 * by openTicketsByAccount for a single PRIMARY (`leads.length === 1`) plus its pre-anchored (re-engaged/
 * recycled) leads.
 *
 * `opts` is the ONLY seam the grouped mode uses to extend this function; both fields default to the
 * flag-off values, so a call with no `opts` behaves exactly as the per-contact (flag-off) path:
 *   - titleSuffix: appended to the ticket title (e.g. ` (+2)` when N secondaries exist).
 *   - extraSameAccount: additional leads (this run's BENCHED secondaries, not present in `leads` itself) to
 *     render in the "Contacts at this account" section, using the richer bench-line format (name, title,
 *     LinkedIn, and their own trigger when it differs) rather than the original terse in-run format.
 */
export async function openTicketsPerContact(
  ctx: RunContext,
  leads: QualifiedLead[],
  coordinator: Coordinator,
  accounts: CandidateAccount[] = [],
  opts: { extraSameAccount?: QualifiedLead[]; titleSuffix?: string } = {},
): Promise<QualifiedLead[]> {
  const out: QualifiedLead[] = [];
  // Mirror EVERY qualified account (not only PM-approved ones, which is all Stage did) so the CRM
  // records what was found. Keyed by the (segment-namespaced) account ref that contacts carry.
  const accountByRef = new Map(accounts.map((a) => [a.ref, a]));

  // Group THIS run's leads by their accountRef so each ticket can list the OTHER contacts found at the
  // same account ("Contacts at this account"). In-run only — no DB round-trip.
  const leadsByAccountRef = new Map<string, QualifiedLead[]>();
  for (const l of leads) {
    const arr = leadsByAccountRef.get(l.contact.accountRef);
    if (arr) arr.push(l);
    else leadsByAccountRef.set(l.contact.accountRef, [l]);
  }
  const extra = opts.extraSameAccount ?? [];

  for (const lead of leads) {
    const c = lead.contact;

    // Mirror the account first so the contact can FK to it (contacts.account_id existed since 0001
    // but was never populated). Best-effort: a contact still mirrors without its account.
    let accountId: string | null = null;
    const acct = accountByRef.get(c.accountRef);
    if (acct) {
      try {
        const ua = await upsertAccountByIdentity({
          apollo_account_id: acct.apolloAccountId ?? null,
          company_name: acct.companyName,
          domain: acct.domain ?? null,
          vertical: acct.vertical ?? null,
          trigger_signal: acct.triggerSignal,
          signal_source: acct.signalSource,
          icp_fit_rationale: acct.icpFitRationale,
        });
        accountId = ua.id;
      } catch (e) {
        ctx.runLog.push(gap('open-tickets', `account upsert failed (${c.companyName}): ${errMsg(e)}`));
      }
    }

    // Early contact mirror — the row must exist before we can anchor a ticket id on it. Idempotent
    // on apollo_contact_id; Stage re-upserts approved leads later (status → ready_for_review). Carries
    // the SDR's per-contact insights/sources so the CRM holds everything found, not just the ticket text.
    let contactUuid: string | null = null;
    try {
      const up = await upsertContact({
        apollo_contact_id: c.apolloContactId,
        account_id: accountId,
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
        insights: c.insights ?? [],
        sources: c.sources ?? [],
        email_enrichment_status: lead.enrichmentNeed === 'needed' ? 'needed' : 'not_needed',
        status: 'qualified',
      });
      contactUuid = up.id;
    } catch (e) {
      ctx.runLog.push(gap('open-tickets', `contact upsert failed (${c.companyName}): ${errMsg(e)}`));
    }

    let ticketId: string | undefined;
    if (contactUuid) {
      const id = await coordinator.createOrGetTicketForContact(
        contactUuid,
        `[${lead.tier}] ${c.companyName} — ${c.firstName} ${c.maskedLastName}${opts.titleSuffix ?? ''}`,
        `**Prospect:** ${c.firstName} ${c.maskedLastName}, ${c.title} @ ${c.companyName}\n**Trigger:** ${c.triggerSignal}\n**Channel:** ${lead.assignedChannel} · **Hook:** \`${lead.assignedHookId}\``,
        'Sourced',
        tierToPriority(lead.tier), // tier → native Linear priority so the board sorts by urgency
      );
      if (id) {
        ticketId = id;
        // Tag the card with its outreach channel (email/linkedin/x) so tracking agents + the board can
        // filter by channel. Best-effort; the name matches CHANNEL_LABELS.
        await coordinator.addLabel(id, lead.assignedChannel);
        const insightLines = c.insights?.length ? `\n\n**Key insights:**\n${c.insights.map((i) => `- ${i}`).join('\n')}` : '';
        // Cited research (METADATA only — never draft copy), rendered inline as clickable [label](url).
        const sourceLine = c.sources?.length ? `\n\n**Sources:** ${c.sources.map((s) => `[${s.label}](${s.url})`).join(' · ')}` : '';
        const triggerLine = c.triggerSourceUrl
          ? `**Trigger:** [${c.triggerSignal}](${c.triggerSourceUrl})`
          : `**Trigger:** ${c.triggerSignal} _(Drafter verifies + links at draft time)_`;
        // Clickable company website — normalize the account domain to https; one line near the trigger.
        const websiteLine = acct?.domain ? `\n**Website:** [${acct.domain}](${httpsLink(acct.domain)})` : '';
        // Real LinkedIn profile when free People Search returned one, else a derived search.
        const linkedinLineSdr = `\n**LinkedIn:** ${linkedinLink(c)}`;
        // Other in-run contacts found at the SAME account — in-run only, no DB round-trip — PLUS any
        // caller-supplied bench secondaries (GTM_ACCOUNT_TICKETS; empty for a normal per-contact call, so
        // this is a no-op spread when opts is omitted).
        const rawSameAccount = (leadsByAccountRef.get(c.accountRef) ?? []).filter((l) => l !== lead);
        const sameAccount = [...rawSameAccount, ...extra];
        const contactsSection = sameAccount.length
          ? `\n\n**Contacts at this account:**\n${sameAccount
              .map((l) => (extra.includes(l) ? benchContactLine(l, c.triggerSignal) : `- ${l.contact.firstName}, ${l.contact.title} — ${linkedinLink(l.contact)}`))
              .join('\n')}`
          : '';
        await coordinator.postWork(
          id,
          'SDR — Sourcing',
          // "Apollo has an email" ≠ "email on file" — phrasing it as "reachable email on file: yes" would
          // teach the AE to mark enrichment not_needed, stranding email-channel leads.
          `${triggerLine}${websiteLine}${linkedinLineSdr}\n\n**Fit:** ${c.icpFitRationale}\n\nSignal: ${c.signalSource} · Apollo has an email available (1-credit reveal): ${c.hasEmail ? 'yes' : 'no'}${insightLines}${sourceLine}${contactsSection}`,
        );
        await coordinator.transition(id, 'Qualified');
        await coordinator.postWork(
          id,
          'AE — Qualification',
          `**Score ${lead.score}/100 — Tier ${lead.tier}**\n${scoreBreakdownText(lead.scoreBreakdown, ctx.config.rubricWeights, ctx.config.tiers)}\n\nRecommended channel: **${lead.assignedChannel}** · hook: \`${lead.assignedHookId}\`\n\n${lead.rationale}`,
        );
      }
    }
    out.push({ ...lead, ticketId, contactUuid: contactUuid ?? undefined });
  }
  return out;
}

/** One "Contacts at this account" line for a BENCHED secondary (one ticket per company):
 *  name, title, LinkedIn, and — only when it differs from the primary's — their own trigger (a secondary can
 *  ride a different signal than the one that won the primary its ticket). */
function benchContactLine(l: QualifiedLead, primaryTrigger: string): string {
  const trigger = l.contact.triggerSignal && l.contact.triggerSignal !== primaryTrigger ? ` — trigger: ${l.contact.triggerSignal}` : '';
  return `- ${l.contact.firstName} ${l.contact.maskedLastName}, ${l.contact.title} — ${linkedinLink(l.contact)}${trigger}`;
}

/** Upsert a SECONDARY lead as a BENCH contact: keeps score/tier/insights/account_id so the CRM
 *  holds everything the SDR/AE found, but opens NO ticket and enters NO draft chain. Best-effort — a failed
 *  upsert only logs a gap (the lead is still named in the primary/existing ticket's comment either way). */
async function benchUpsertLead(ctx: RunContext, lead: QualifiedLead, accountId: string | null): Promise<string | undefined> {
  const c = lead.contact;
  try {
    const up = await upsertContact({
      apollo_contact_id: c.apolloContactId,
      account_id: accountId,
      full_name: `${c.firstName} ${c.maskedLastName}`,
      title: c.title,
      seniority: c.seniority ?? null,
      linkedin_url: c.linkedinUrl ?? null,
      score: lead.score,
      score_breakdown: lead.scoreBreakdown,
      tier: lead.tier,
      disposition: lead.disposition,
      insights: c.insights ?? [],
      sources: c.sources ?? [],
      status: 'bench',
    });
    return up.id;
  } catch (e) {
    ctx.runLog.push(gap('open-tickets', `bench upsert failed (${c.companyName} / ${c.firstName}): ${errMsg(e)}`));
    return undefined;
  }
}

/** Cross-run attach: post ONE comment on the account's EXISTING ticket naming every new contact
 *  found tonight — name, title, LinkedIn, score/tier, and tonight's trigger — sorted best-first for
 *  readability. No board-state change (label/priority/transition untouched): the ticket stays wherever the
 *  operator left it. Caller filters `groupLeads` down to genuinely-new contacts first (findBenchedAccountContactIds)
 *  and skips this call entirely when that list is empty — Linear is append-only, so an unfiltered call would
 *  duplicate the same "new contact(s)" comment every subsequent run a bench contact is (harmlessly) re-sourced. */
async function postAttachComment(coordinator: Coordinator, issueId: string, companyName: string, groupLeads: QualifiedLead[]): Promise<void> {
  const lines = [...groupLeads]
    .sort((a, b) => b.score - a.score)
    .map(
      (l) =>
        `- ${l.contact.firstName} ${l.contact.maskedLastName}, ${l.contact.title} — ${linkedinLink(l.contact)} · Score ${l.score}/100 (Tier ${l.tier}) · Trigger: ${l.contact.triggerSignal}`,
    );
  await coordinator.postWork(issueId, `SDR — new contact(s) found at ${companyName}`, lines.join('\n'));
}

/**
 * One ticket per company (GTM_ACCOUNT_TICKETS): group tonight's qualified leads by
 * COMPANY IDENTITY (accountIdentity — domain → else name, mirrors db/migrations/0005's account_identity
 * exactly) rather than the in-run accountRef, because two SDR segments can mint DIFFERENT local refs for the
 * SAME real company.
 *
 * RE-ENGAGED / RECYCLED LEADS ARE EXCLUDED FROM GROUPING: they arrive with `contactUuid` already set
 * (re-engage.ts / recycle.ts upsert the contact themselves before emitting a pursued lead) — they are
 * CONTINUING one specific contact's existing campaign, and campaign_state/intake/approvals/followups are all
 * keyed off that exact contact. Grouping/benching them here could silently strand an in-flight campaign. So a
 * lead with a pre-set contactUuid always takes the per-contact path unchanged; only
 * genuinely NET-NEW leads (contactUuid unset — qualify() never sets one) are grouped by company identity
 * below. Their ticket is opened/reused FIRST (openTicketsPerContact above), which can freshly SET their
 * linear_issue_id mid-run — `preAnchoredContactUuids` below excludes those THIS-RUN continuation tickets from
 * the net-new attach lookup so a same-night sibling never gets silently subsumed into someone else's
 * re-engagement thread instead of getting its own primary evaluation.
 *
 * Per identity group of net-new leads:
 *   - SELF-MATCH: a lead re-sourced after a crashed/partial run (contacts.status='qualified' isn't in
 *     IN_PIPELINE_CONTACT_STATUSES, so crmFilter doesn't drop it) can find its OWN prior ticket via
 *     findActiveAccountTicket. Benching a contact onto a comment on its OWN ticket would clobber its status
 *     'qualified'→'bench' and strand the ticket (bench is excluded from ACTIVE, so the next run opens a
 *     SECOND ticket for the same company). Detected by apolloContactId match; that lead is routed through
 *     openTicketsPerContact (idempotently REUSES its ticket) as the group's primary instead.
 *   - CROSS-RUN ATTACH, no self-match: an account that already has a live ticket
 *     (findActiveAccountTicket, cross-checked against Linear via coordinator.isIssueLive — sweepStaleWip
 *     /holdTicket can move a card to Trash/Canceled without ever touching contacts.status, so the DB signal
 *     alone can be stale) gets NO new ticket tonight — every lead in the group is bench-upserted; ONE comment
 *     naming only the genuinely-NEW contacts (findBenchedAccountContactIds excludes anyone already benched on
 *     a prior run — Linear is append-only, so re-announcing the same roster nightly would pile up duplicate
 *     comments) is posted on the existing ticket. A lookup FAILURE falls back to the per-lead path for the
 *     WHOLE group — never silently drops leads.
 *   - Otherwise the highest-scoring lead (pickPrimary) becomes the ticket's PRIMARY and flows exactly like
 *     the per-contact path (drafted/QA'd/reviewed/staged normally); the rest bench-upsert and are listed on
 *     the primary's "Contacts at this account" section, and the ticket title gains a ` (+N)` suffix.
 */
async function openTicketsByAccount(ctx: RunContext, leads: QualifiedLead[], coordinator: Coordinator, accounts: CandidateAccount[]): Promise<QualifiedLead[]> {
  const preAnchored = leads.filter((l) => l.contactUuid);
  const netNew = leads.filter((l) => !l.contactUuid);

  const out: QualifiedLead[] = preAnchored.length > 0 ? await openTicketsPerContact(ctx, preAnchored, coordinator, accounts) : [];
  // This run's own re-engage/recycle continuation contacts — see docblock above.
  const preAnchoredContactUuids = new Set(preAnchored.map((l) => l.contactUuid).filter((x): x is string => Boolean(x)));

  const accountByRef = new Map(accounts.map((a) => [a.ref, a]));
  const groups = new Map<string, QualifiedLead[]>();
  for (const lead of netNew) {
    const acct = accountByRef.get(lead.contact.accountRef);
    const identity = accountIdentity(acct?.domain, acct?.companyName ?? lead.contact.companyName, acct?.ref ?? lead.contact.accountRef);
    const arr = groups.get(identity);
    if (arr) arr.push(lead);
    else groups.set(identity, [lead]);
  }

  for (const groupLeads of groups.values()) {
    const primary = pickPrimary(groupLeads);
    const secondaries = groupLeads.filter((l) => l !== primary);
    const acct = accountByRef.get(primary.contact.accountRef) ?? groupLeads.map((l) => accountByRef.get(l.contact.accountRef)).find((a): a is CandidateAccount => a !== undefined);
    const companyName = acct?.companyName ?? primary.contact.companyName;

    // One account upsert per GROUP (not per lead) — every member shares the same identity, so this always
    // resolves to the SAME row (onConflict: account_identity, migration 0005) regardless of which member's
    // account data we send.
    let accountId: string | null = null;
    if (acct) {
      try {
        const ua = await upsertAccountByIdentity({
          apollo_account_id: acct.apolloAccountId ?? null,
          company_name: acct.companyName,
          domain: acct.domain ?? null,
          vertical: acct.vertical ?? null,
          trigger_signal: acct.triggerSignal,
          signal_source: acct.signalSource,
          icp_fit_rationale: acct.icpFitRationale,
        });
        accountId = ua.id;
      } catch (e) {
        ctx.runLog.push(gap('open-tickets', `account upsert failed (${companyName}): ${errMsg(e)}`));
      }
    }

    if (accountId) {
      let existing: { contactId: string; apolloContactId: string | null; linearIssueId: string } | null = null;
      let lookupFailed = false;
      try {
        existing = await findActiveAccountTicket(accountId);
      } catch (e) {
        lookupFailed = true;
        ctx.runLog.push(gap('open-tickets', `active-ticket lookup failed (${companyName}) — falling back to per-lead ticketing: ${errMsg(e)}`));
      }
      if (lookupFailed) {
        // Never silently lose leads: every lead in this group opens (or reuses) its OWN ticket, exactly like
        // the flag-off path.
        out.push(...(await openTicketsPerContact(ctx, groupLeads, coordinator, accounts)));
        continue;
      }
      // This run's OWN re-engage/recycle continuation ticket — not a cross-run attach target (see docblock).
      if (existing && preAnchoredContactUuids.has(existing.contactId)) existing = null;
      if (existing) {
        // SELF-MATCH: the "existing" ticket is owned by a lead IN THIS GROUP (a re-trigger re-sourced a
        // contact that already has a ticket from earlier tonight/a crashed run — see docblock). Route it
        // through the reuse path as the primary instead of benching the group onto its own card.
        const selfMatch = groupLeads.find((l) => l.contact.apolloContactId === existing!.apolloContactId);
        if (selfMatch) {
          const othersForSelf = groupLeads.filter((l) => l !== selfMatch);
          const selfTitleSuffix = othersForSelf.length > 0 ? ` (+${othersForSelf.length})` : undefined;
          const selfOut = await openTicketsPerContact(ctx, [selfMatch], coordinator, accounts, { extraSameAccount: othersForSelf, titleSuffix: selfTitleSuffix });
          const selfTicketId = selfOut[0]!.ticketId;
          out.push(selfOut[0]!);
          for (const l of othersForSelf) {
            const contactUuid = await benchUpsertLead(ctx, l, accountId);
            // primaryTicketId (reveal visibility): routes a later reveal of THIS bench lead onto
            // the self-match's own ticket.
            out.push({ ...l, benched: true, ticketId: undefined, contactUuid, primaryTicketId: selfTicketId });
          }
          continue;
        }
        // A status-only match can point at a DEAD card: sweepStaleWip/holdTicket move a stranded WIP card to
        // Trash/Canceled but never touch contacts.status (a Linear-only write), so a swept ticket keeps
        // matching ACCOUNT_TICKET_ACTIVE_STATUSES forever. Confirm Linear agrees before trusting it as "the
        // account's live ticket" — otherwise every future contact at this company benches onto a card the
        // operator will never see, permanently starving it of new tickets.
        const live = await coordinator.isIssueLive(existing.linearIssueId);
        if (live) {
          // Genuine cross-run attach: bench-upsert every lead (idempotent — refreshes score/tier/insights even
          // for a contact already benched on a prior night), but only ANNOUNCE the ones not already benched —
          // Linear is append-only, so re-posting a byte-identical "new contact(s) found" comment every run a
          // bench contact is (harmlessly) re-sourced would pile up duplicates forever.
          let alreadyBenched = new Set<string>();
          try {
            alreadyBenched = await findBenchedAccountContactIds(accountId);
          } catch (e) {
            ctx.runLog.push(gap('open-tickets', `benched-roster lookup failed (${companyName}) — announcing the full group: ${errMsg(e)}`));
          }
          for (const l of groupLeads) {
            const contactUuid = await benchUpsertLead(ctx, l, accountId);
            // primaryTicketId (reveal visibility): the ATTACH branch has no in-run primary lead at
            // all (the ticket belongs to a contact from a PRIOR run) — route straight to the existing ticket.
            out.push({ ...l, benched: true, ticketId: undefined, contactUuid, primaryTicketId: existing.linearIssueId });
          }
          const freshLeads = groupLeads.filter((l) => !alreadyBenched.has(l.contact.apolloContactId));
          if (freshLeads.length > 0) await postAttachComment(coordinator, existing.linearIssueId, companyName, freshLeads);
          continue;
        }
        // else: the matched ticket is dead on the board — fall through to NORMAL (open a fresh primary).
      }
    }

    // NORMAL: no active prior ticket for this account (or the account upsert itself failed — degrade to
    // opening the primary's ticket anyway, without accountId, rather than losing the group). The primary
    // flows exactly like the per-contact path; secondaries bench and are listed on its ticket.
    const titleSuffix = secondaries.length > 0 ? ` (+${secondaries.length})` : undefined;
    const primaryOut = await openTicketsPerContact(ctx, [primary], coordinator, accounts, { extraSameAccount: secondaries, titleSuffix });
    const primaryTicketId = primaryOut[0]!.ticketId;
    out.push(primaryOut[0]!);
    for (const l of secondaries) {
      const contactUuid = await benchUpsertLead(ctx, l, accountId);
      // primaryTicketId (reveal visibility): routes a later reveal of THIS bench secondary onto
      // the group's freshly-opened primary ticket.
      out.push({ ...l, benched: true, ticketId: undefined, contactUuid, primaryTicketId });
    }
  }
  return out;
}

/** After drafting: advance each ticketed lead to Drafting + post its drafts. Best-effort. */
export async function advanceDrafting(coordinator: Coordinator, leads: QualifiedLead[], packages: DraftPackage[]): Promise<void> {
  const pkgByContact = new Map(packages.map((p) => [p.apolloContactId, p]));
  for (const lead of leads) {
    if (!lead.ticketId) continue;
    await coordinator.transition(lead.ticketId, 'Drafting');
    const pkg = pkgByContact.get(lead.contact.apolloContactId);
    if (pkg) await coordinator.postWork(lead.ticketId, 'Drafter — Outreach', draftsText(pkg.drafts));
  }
}

/** After QA: advance each ticketed lead to QA + post the per-prospect QA outcome (incl. the flag
 *  reason when nothing passed, so a held ticket explains itself on the board). Best-effort. */
export async function advanceQa(coordinator: Coordinator, leads: QualifiedLead[], qa: QaResult): Promise<void> {
  const passedByContact = new Map<string, number>();
  for (const d of qa.passed) passedByContact.set(d.apolloContactId, (passedByContact.get(d.apolloContactId) ?? 0) + 1);
  const flagsByContact = new Map<string, string[]>();
  for (const f of qa.flagged) {
    const arr = flagsByContact.get(f.draft.apolloContactId) ?? [];
    arr.push(f.guardrail ? `${f.reason} (${f.guardrail})` : f.reason);
    flagsByContact.set(f.draft.apolloContactId, arr);
  }
  const summaryBlock = qa.summary ? `${qa.summary}\n\n` : '';
  for (const lead of leads) {
    if (!lead.ticketId) continue;
    await coordinator.transition(lead.ticketId, 'QA');
    const passed = passedByContact.get(lead.contact.apolloContactId) ?? 0;
    if (passed > 0) {
      await coordinator.postWork(lead.ticketId, 'QA — Validation', `${summaryBlock}**${passed} draft(s) passed QA.**`);
    } else {
      const reasons = [...new Set(flagsByContact.get(lead.contact.apolloContactId) ?? [])];
      const why = reasons.length ? `\n\n**Why held:**\n${reasons.map((r) => `- ${r}`).join('\n')}` : '';
      await coordinator.postWork(lead.ticketId, 'QA — Validation', `${summaryBlock}**No draft passed QA — held here.**${why}`);
    }
  }
}

/** Heading `postRevealsToTickets` posts — exported so callers and tests can recognize an already-posted
 *  reveal via the SAME text instead of duplicating the string. Leads with '**PM —' (AGENT_HEADING-safe,
 *  matching every other agent post — never misread as a fresh operator gesture on a later board scan). */
export const REVEAL_HEADING = 'PM — emails revealed 📧';

/**
 * Reveal visibility: tickets open BEFORE enrich (pipeline order: qualify → openTickets → enrich → draft),
 * so without this a successful reveal would only land in the CRM — the board would keep showing the masked
 * name and no email all the way to approval time. Call this right after the enrich phase
 * (pipeline.ts), mode-agnostic: it fires purely off `enrichResult`, so a nightly eager reveal (GTM_EAGER_REVEAL)
 * and a legacy Phase-C budget reveal both surface identically, and zero reveals this run is a no-op (Phase A/B
 * unaffected).
 *
 * For every ticket owed a reveal — its own contact's ticket (a normal/primary/preAnchored lead), or the
 * ticket a BENCH lead's reveal routes to via `primaryTicketId` (stamped by openTicketsByAccount) — posts ONE
 * `REVEAL_HEADING` comment listing every reveal that belongs there ('Full Name — email', bench lines marked
 * '(bench)'). Also un-masks the PRIMARY's own ticket TITLE when ITS OWN reveal carried a name — rebuilt from
 * lead data (`[TIER] Company — Full Name` + the existing ` (+N)` suffix when bench mates exist), never
 * string-replaced on the old title. A bench reveal never renames someone else's ticket.
 *
 * Best-effort per ticket: coordinator.postWork/updateTicketTitle degrade to a no-op + gap on their own
 * (the Coordinator contract) — a Linear hiccup here never aborts the run, it just leaves that one ticket
 * un-surfaced until the structural idempotency below lets a LATER run try again.
 *
 * IDEMPOTENCY: enrich() never re-reveals a contact that already holds a work_email — every path (legacy AND
 * eager) excludes it from `need` via getContactIdsWithWorkEmail — so a given apolloContactId can appear in
 * `enrichResult.enriched` at most ONCE across its whole lifetime. A reveal post therefore can't duplicate
 * across runs by construction; no re-run guard is needed here.
 */
export async function postRevealsToTickets(coordinator: Coordinator, leads: QualifiedLead[], enrichResult: EnrichResult): Promise<void> {
  if (enrichResult.enriched.length === 0) return;
  const revealByContactId = new Map(enrichResult.enriched.map((e) => [e.apolloContactId, e]));

  const linesByTicket = new Map<string, string[]>();
  for (const lead of leads) {
    const reveal = revealByContactId.get(lead.contact.apolloContactId);
    if (!reveal) continue;
    const target = lead.benched ? lead.primaryTicketId : lead.ticketId;
    if (!target) continue; // no ticket to surface on (Linear off, the upsert failed, or an unrouted bench lead)
    const name = reveal.fullName ?? `${lead.contact.firstName} ${lead.contact.maskedLastName}`;
    const line = `${name} — ${reveal.email}${lead.benched ? ' (bench)' : ''}`;
    const arr = linesByTicket.get(target);
    if (arr) arr.push(line);
    else linesByTicket.set(target, [line]);
  }

  for (const [ticketId, lines] of linesByTicket) {
    await coordinator.postWork(ticketId, REVEAL_HEADING, lines.map((l) => `- ${l}`).join('\n'));
  }

  // Title un-mask — ONLY the primary's own reveal moves its own ticket's title.
  for (const lead of leads) {
    if (lead.benched || !lead.ticketId) continue;
    const reveal = revealByContactId.get(lead.contact.apolloContactId);
    if (!reveal?.fullName) continue;
    const benchCount = leads.filter((l) => l.primaryTicketId === lead.ticketId).length;
    const suffix = benchCount > 0 ? ` (+${benchCount})` : '';
    await coordinator.updateTicketTitle(lead.ticketId, `[${lead.tier}] ${lead.contact.companyName} — ${reveal.fullName}${suffix}`);
  }
}
